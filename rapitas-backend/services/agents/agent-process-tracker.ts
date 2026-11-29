/**
 * AgentProcessTracker
 *
 * Persists agent-related process PIDs to files so that zombie processes
 * can be tracked and cleaned up after a crash. Kills go through the shared
 * identity-verified kill (process-kill/): a PID whose birth no longer matches
 * what was recorded is never killed (task 1575).
 * NOTE: Never kills the backend or its ancestors — per CLAUDE.md constraint.
 */

import { existsSync, mkdirSync, writeFileSync, unlinkSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../../config/logger';
import {
  listWindowsProcessSnapshot,
  collectKillTargets,
  verifiedWalkRoot,
  withDescendants,
} from './process-tree-kill';
import {
  backendProtectedPids,
  warnIfShadowingBackendPort,
} from './agent-process-tracker-protection';
import { partitionKillTargets } from './safe-kill-targets';
import { isPidAlive } from '../../utils/common/pid-alive';
import {
  killVerifiedSync,
  spawnIdentity,
  type ProcessIdentity,
} from './process-kill/verified-kill';
import { spawnRecordForPid } from '../../../scripts/process-kill/verified-kill.cjs';

export { resetBackendProtectedPidsCache } from './agent-process-tracker-protection';

// Re-exported so agent runners get the capture + kill pair from one module. The
// capture includes descendants recorded during the run (descendant-tracker.ts).
export { captureTrackedDescendants as captureDescendants } from './descendant-tracker';

const logger = createLogger('agent-process-tracker');

/** Process info recorded in PID files. */
interface ProcessInfo {
  pid: number;
  role: 'worker' | 'cli-agent';
  taskId?: number;
  executionId?: number;
  startedAt: string;
  parentPid: number;
  /**
   * When the process was spawned (epoch ms). Its birth must fall inside the
   * spawn window for a later cleanup to kill it (task 1575: PID reuse).
   */
  spawnedAtMs?: number;
  /** Exact birth (UTC ticks), when the caller read it from a process table. */
  birth?: string;
  /** Executable name, when known. */
  exe?: string;
}

/**
 * The identity a PID file proves, or null for a legacy file without one.
 *
 * @param info - Parsed PID file / PID ファイルの内容
 * @returns Identity to verify before killing / 停止前に照合する身元
 */
function pidFileIdentity(info: ProcessInfo): ProcessIdentity | null {
  // NOTE: Only an exact birth plus exe proves the PID (task 1575, Q1). A
  // spawnedAtMs-only file (the previous format) is treated as legacy.
  if (typeof info.birth === 'string' && /^\d+$/.test(info.birth) && info.exe) {
    return { pid: info.pid, birth: info.birth, exe: info.exe, spec: 'pid-file' };
  }
  return null;
}

function writePidFile(filepath: string, info: ProcessInfo): void {
  writeFileSync(filepath, JSON.stringify(info, null, 2), 'utf-8');
}

const PID_DIR = join(process.cwd(), '.agent-pids');

/**
 * Ensure the PID directory exists.
 */
function ensurePidDir(): void {
  if (!existsSync(PID_DIR)) {
    mkdirSync(PID_DIR, { recursive: true });
  }
}

/**
 * Check whether a process is still alive (cross-platform).
 *
 * @param pid - Process ID to check / チェック対象のプロセスID
 * @returns true if the process is alive / 生存していれば true
 */
function isProcessAlive(pid: number): boolean {
  // NOTE: In-process; this used to run a blocking execSync tasklist per PID file.
  return isPidAlive(pid);
}

/**
 * Write a PID file for an agent-related process.
 *
 * @param info - Process info to register / 登録対象のプロセス情報
 */
export function registerProcess(info: ProcessInfo): void {
  try {
    ensurePidDir();
    const filename = `${info.role}-${info.pid}.pid`;
    const filepath = join(PID_DIR, filename);
    // NOTE: The identity is the one read at spawn (process-priority.ts). When
    // that read is still running, the file is written now and rewritten once
    // it finishes. A file without an identity is never killed (task 1575).
    const rec = info.birth ? null : spawnRecordForPid(info.pid);
    if (rec?.state === 'ready' && rec.identity) {
      writePidFile(filepath, { ...info, birth: rec.identity.birth, exe: rec.identity.exe });
    } else {
      writePidFile(filepath, info);
      if (rec?.state === 'pending' && rec.promise) {
        void rec.promise.then((id) => {
          if (id && existsSync(filepath)) {
            writePidFile(filepath, { ...info, birth: id.birth, exe: id.exe });
          }
        });
      }
    }
    logger.info({ pid: info.pid, role: info.role }, '[ProcessTracker] Registered process');
  } catch (error) {
    logger.error({ err: error }, '[ProcessTracker] Failed to register process');
  }
}

/**
 * Remove a PID file to stop tracking a process.
 *
 * @param pid - Process ID to unregister / 対象プロセスID
 */
export function unregisterProcess(pid: number): void {
  try {
    const files = existsSync(PID_DIR) ? readdirSync(PID_DIR) : [];
    for (const file of files) {
      if (file.includes(`-${pid}.pid`)) {
        unlinkSync(join(PID_DIR, file));
        logger.info({ pid }, '[ProcessTracker] Unregistered process');
        return;
      }
    }
  } catch (error) {
    logger.error({ err: error, pid }, '[ProcessTracker] Failed to unregister process');
  }
}

/**
 * Count tracked processes of a role whose PID is still alive. Consumed by the
 * task-boundary restart governance (quiescence condition b: no live auxiliary
 * CLI children). Stale PID files (dead process, unparsable content) are
 * removed on the way, so a leaked file can never pin the count above zero
 * forever and permanently block the boundary restart.
 *
 * @param role - Tracked role to count / 集計対象のロール
 * @returns Number of live tracked processes for the role / 生存中の追跡プロセス数
 */
export function countLiveTrackedProcesses(role: ProcessInfo['role']): number {
  try {
    if (!existsSync(PID_DIR)) {
      return 0;
    }
    const files = readdirSync(PID_DIR).filter(
      (f) => f.startsWith(`${role}-`) && f.endsWith('.pid'),
    );
    let live = 0;
    for (const file of files) {
      const filepath = join(PID_DIR, file);
      try {
        const info: ProcessInfo = JSON.parse(readFileSync(filepath, 'utf-8'));
        if (isProcessAlive(info.pid)) {
          live++;
        } else {
          unlinkSync(filepath);
        }
      } catch {
        // Unparsable = untrackable; remove so it cannot inflate future counts.
        try {
          unlinkSync(filepath);
        } catch {
          // ignore
        }
      }
    }
    return live;
  } catch (error) {
    // NOTE: Fail-open (0): an fs error must not wedge the boundary restart forever.
    logger.warn({ err: error, role }, '[ProcessTracker] Failed to count live processes');
    return 0;
  }
}

/**
 * Scan all PID files, kill zombie processes, and remove their PID files.
 * Protects any process listening on port 3001.
 *
 * @returns Number of processes killed / killしたプロセス数
 */
export function cleanupZombieProcesses(): number {
  let killedCount = 0;

  try {
    if (!existsSync(PID_DIR)) {
      return 0;
    }

    const files = readdirSync(PID_DIR).filter((f) => f.endsWith('.pid'));
    if (files.length === 0) {
      return 0;
    }

    logger.info(
      { count: files.length },
      '[ProcessTracker] Scanning PID files for zombie processes',
    );

    const identities: ProcessIdentity[] = [];
    for (const file of files) {
      const filepath = join(PID_DIR, file);
      try {
        const content = readFileSync(filepath, 'utf-8');
        const info: ProcessInfo = JSON.parse(content);

        if (!isProcessAlive(info.pid)) {
          unlinkSync(filepath);
          logger.info(
            { pid: info.pid, role: info.role },
            '[ProcessTracker] Removed stale PID file',
          );
          continue;
        }

        // NOTE: Protect the backend itself — not merely whatever holds its port.
        if (backendProtectedPids().has(info.pid)) {
          logger.warn(
            { pid: info.pid },
            '[ProcessTracker] Skipping process — it is the backend or an ancestor of it',
          );
          unlinkSync(filepath);
          continue;
        }
        // NOTE: A legacy file (no spawn time, no birth) cannot prove that the
        // live PID is still the process it recorded. It used to be killed with
        // `taskkill /F /T` regardless, the shape that can take explorer.exe
        // down after PID reuse (task 1575, 2026-11-27).
        const identity = pidFileIdentity(info);
        unlinkSync(filepath);
        if (!identity) {
          logger.warn(
            { pid: info.pid, role: info.role },
            '[ProcessTracker] Legacy PID file without identity — removed without killing',
          );
          continue;
        }
        warnIfShadowingBackendPort(info.pid);
        identities.push(identity);
      } catch (fileError) {
        logger.warn({ err: fileError, file }, '[ProcessTracker] Invalid PID file, removing');
        try {
          unlinkSync(filepath);
        } catch {
          // ignore
        }
      }
    }

    if (identities.length > 0) {
      logger.info(
        { pids: identities.map((i) => i.pid) },
        '[ProcessTracker] Killing zombie processes after identity check',
      );
      // One table read and one kill helper for every file.
      const report = killVerifiedSync({
        targets: identities,
        tree: true,
        source: 'pid-file-cleanup',
        reason: 'zombie agent process from a PID file',
        protectedPids: backendProtectedPids(),
        timeoutMs: 15_000,
      });
      const roots = new Set(identities.map((i) => i.pid));
      killedCount = report.killed.filter((p) => roots.has(p)).length;
    }
  } catch (error) {
    logger.error({ err: error }, '[ProcessTracker] Failed to cleanup zombie processes');
  }

  if (killedCount > 0) {
    logger.info({ killedCount }, '[ProcessTracker] Zombie cleanup complete');
  }

  return killedCount;
}

/**
 * PIDs of registered agent processes that are still alive. Read from the PID
 * files, so a crash between register and unregister only over-protects.
 */
function liveRegisteredAgentPids(): number[] {
  try {
    if (!existsSync(PID_DIR)) return [];
    return readdirSync(PID_DIR)
      .map((f) => /-(\d+)\.pid$/.exec(f)?.[1])
      .filter((v): v is string => !!v)
      .map(Number)
      .filter((p) => Number.isInteger(p) && p > 0 && isProcessAlive(p));
  } catch {
    return [];
  }
}

/**
 * Force-kill a process tree after verifying every member's identity.
 *
 * Used to reap an agent CLI process that lingered after its run completed
 * (on Windows, stdio 'close' does not guarantee the process exited, so a done
 * `claude --print` can stay resident as a zombie), and to tear down launched
 * app-under-test trees. The target set comes from one full process snapshot:
 * the root (when its spawn was recorded), the descendants captured earlier,
 * snapshot descendants born after their parent, and — with a `.worktrees`
 * `workdir` — orphans reachable only by command-line match. Each is killed
 * only when its birth still matches (verified-kill.cjs), so a reused PID is
 * never taken. Never kills the backend or its ancestors.
 *
 * @param pid - Root process ID of the tree / 終了対象ツリーのルートPID
 * @param opts.workdir - Launch cwd for orphan matching / 起動時の作業ディレクトリ
 * @param opts.knownTargets - Descendant identities captured earlier, while
 *        their parent links were still live / 事前に捕捉した子孫の身元
 * @returns true if at least one process was killed / 1つ以上止めたら true
 */
export function killProcessTreeSafely(
  pid: number,
  opts: {
    workdir?: string;
    knownTargets?: Iterable<ProcessIdentity>;
    rootIdentity?: ProcessIdentity | null;
  } = {},
): boolean {
  try {
    // NOTE: [] on enumeration failure; verified-kill then re-reads, and refuses
    // everything if that fails too (an unidentified process is never killed).
    const snapshot = listWindowsProcessSnapshot();
    const targets: ProcessIdentity[] = [];
    const root = opts.rootIdentity === undefined ? spawnIdentity(pid) : opts.rootIdentity;
    const rootRow = snapshot.find((e) => e.pid === pid);
    // NOTE: Descendants are followed only from a root whose identity still
    // matches. A reused root PID's children belong to someone else (task 1575, R2).
    const rootOk = verifiedWalkRoot(snapshot, pid, root) === pid;
    if (root?.pid === pid || rootRow) {
      targets.push({ ...(root?.pid === pid ? root : {}), pid, spec: 'root' });
    }
    // Descendants remembered by the caller BEFORE the grace period, while the
    // parent links still existed (see captureDescendants). Without these, a
    // survivor whose intermediate parent has since exited is unreachable.
    for (const t of opts.knownTargets ?? []) {
      if (t.pid !== process.pid) targets.push({ ...t, spec: t.spec ?? 'known' });
    }
    if (opts.workdir && snapshot.length > 0) {
      // Live agents (and their children) are spared from the workdir match.
      const spare = withDescendants(snapshot, [
        ...liveRegisteredAgentPids().filter((p) => p !== pid),
        ...(!rootOk && rootRow ? [pid] : []),
      ]);
      const byPid = new Map(snapshot.map((e) => [e.pid, e]));
      for (const t of collectKillTargets(snapshot, rootOk ? pid : -1, opts.workdir, spare)) {
        const e = byPid.get(t);
        // The identity comes from the same snapshot that selected it.
        if (e?.birth && e.exe && t !== pid && !targets.some((target) => target.pid === t))
          targets.push({ pid: t, birth: e.birth, exe: e.exe, cmd: e.cmd, spec: 'sweep' });
      }
    }
    if (targets.length === 0) return false;

    // NOTE: Second guard after the identity walk (e16d421c0, 2026-11-29): only an
    // agent-started executable may be killed. On 2026-11-30 a reaped root PID
    // matched the stale parent PID of wininit's tree, and 195 system processes
    // became targets; the frontend and worker died with them.
    if (process.platform === 'win32' && snapshot.length > 0) {
      const { safe, refused } = partitionKillTargets(
        snapshot,
        targets.map((t) => t.pid),
      );
      if (refused.length > 0) {
        logger.warn({ pid, refused }, '[ProcessTracker] Refusing to kill non-agent processes');
      }
      const keep = new Set(safe);
      for (let i = targets.length - 1; i >= 0; i--) {
        if (!keep.has(targets[i].pid)) targets.splice(i, 1);
      }
      if (targets.length === 0) return false;
    }

    // NOTE: No pre-built table: the shared kill re-reads it WITH the backend
    // port owners, so the 3001 listener stays protected (task 1575, R1). An
    // empty portOwners list used to drop that protection on this path.
    const report = killVerifiedSync({
      targets,
      tree: opts.rootIdentity === undefined || !!opts.workdir,
      strictBirth: true,
      unverifiedAs: 'unresolved',
      source: 'process-tree',
      reason: opts.workdir ? `reap tree and sweep ${opts.workdir}` : 'reap tree',
      protectedPids: backendProtectedPids(snapshot),
      timeoutMs: 15_000,
    });
    for (const t of report.targets) {
      if (t.result === 'refused' && t.why === 'protected-pid') {
        logger.warn(
          { pid: t.pid },
          '[ProcessTracker] Refusing to kill — it is the backend or an ancestor of it',
        );
      }
    }
    if (report.killed.length === 0) return false;
    for (const k of report.killed) warnIfShadowingBackendPort(k);
    logger.info({ pid, killed: report.killed }, '[ProcessTracker] Reaped lingering process tree');
    return true;
  } catch (err) {
    logger.debug(
      { err, pid },
      '[ProcessTracker] killProcessTreeSafely no-op (likely already gone)',
    );
    return false;
  }
}

/**
 * Delete all PID files without killing processes (for dev.js startup cleanup).
 */
export function clearAllPidFiles(): void {
  try {
    if (!existsSync(PID_DIR)) {
      return;
    }

    const files = readdirSync(PID_DIR).filter((f) => f.endsWith('.pid'));
    for (const file of files) {
      try {
        unlinkSync(join(PID_DIR, file));
      } catch {
        // ignore
      }
    }

    if (files.length > 0) {
      logger.info({ count: files.length }, '[ProcessTracker] Cleared all PID files');
    }
  } catch (error) {
    logger.error({ err: error }, '[ProcessTracker] Failed to clear PID files');
  }
}
