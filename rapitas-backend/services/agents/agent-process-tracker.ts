/**
 * AgentProcessTracker
 *
 * Persists agent-related process PIDs to files so that zombie processes
 * can be tracked and cleaned up after a crash.
 * NOTE: Never kills processes listening on port 3001 (backend server) — per CLAUDE.md constraint.
 */

import { existsSync, mkdirSync, writeFileSync, unlinkSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';
import { createLogger } from '../../config/logger';
import {
  listWindowsProcessSnapshot,
  collectKillTargets,
  needsProcessSnapshot,
  withDescendants,
  type ProcessSnapshotEntry,
} from './process-tree-kill';
import { ancestorPids, parseListenerPids } from './backend-process-identity';
import { namePidsWithTasklist, partitionKillTargets } from './safe-kill-targets';
import { isPidAlive } from '../../utils/common/pid-alive';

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
 * Check whether killing a PID would take the backend down.
 *
 * NOTE: identity, not port. This guard used to refuse anything LISTENING on
 * 3001, which protected an INTRUDER on that port as readily as the backend —
 * measured 2026-10-12 (task #1212): a generated project's dev server
 * auto-incremented onto `[::]:3001` and became permanently unreapable, exactly
 * the ghost-listener shape that cost a two-hour outage on 2026-10-10. The
 * reaper runs inside the backend, so the backend is this process and its
 * ancestors (killing backend-wrapper.ps1 ends the backend too); everything else
 * is reapable regardless of which port it holds.
 *
 * @param pid - Process ID to check / チェック対象のプロセスID
 * @returns true when the PID must not be killed / kill してはいけなければ true
 */
function backendProtectedPids(snapshot?: ProcessSnapshotEntry[]): Set<number> {
  // Resolved ONCE per backend process. This set is `process.pid` plus its
  // ancestors, which cannot change while this process runs, and the only way
  // to learn it on Windows is a machine-wide PowerShell snapshot —
  // `execSync`, 15s timeout, blocking the event loop for its whole duration.
  //
  // Measured 2026-10-13: resolving it per call added that blocking snapshot to
  // every aux-CLI cleanup and every agent teardown (the `knownTargets` callers
  // in aux-cli-cleanup and the three agent runners), paths that previously took
  // no snapshot at all. 41 event-loop-lag entries and two self-healing
  // restarts in one day, the last stall 22.5s — the same order as one snapshot
  // timeout. Caching removes the regression without weakening the guard.
  if (cachedProtectedPids) return cachedProtectedPids;
  try {
    const byPid = new Map<number, number>();
    // Reuse a snapshot the caller already paid for; only pay for one otherwise.
    const entries = snapshot?.length ? snapshot : readProcessParents();
    for (const e of entries) byPid.set(e.pid, e.ppid);
    const resolved = ancestorPids(process.pid, (p) => byPid.get(p));
    // Only cache a real answer: a failed enumeration yields just {self}, and
    // caching that would permanently drop the wrapper from the guard.
    if (resolved.size > 1 || byPid.size > 0) cachedProtectedPids = resolved;
    return resolved;
  } catch {
    // Unknown ancestry must still protect the backend process itself.
    return new Set([process.pid]);
  }
}

/** Memoized backend ancestry; see {@link backendProtectedPids}. */
let cachedProtectedPids: Set<number> | null = null;

/** Drop the memo so a test can exercise resolution again. */
export function resetBackendProtectedPidsCache(): void {
  cachedProtectedPids = null;
}

/** pid/ppid pairs for the whole machine, or [] when enumeration fails. */
function readProcessParents(): ProcessSnapshotEntry[] {
  if (process.platform === 'win32') return listWindowsProcessSnapshot();
  try {
    const out = execSync('ps -eo pid=,ppid=', { stdio: 'pipe', timeout: 5000 }).toString();
    return out
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(([p, pp]) => Number.isInteger(p) && Number.isInteger(pp))
      .map(([pid, ppid]) => ({ pid, ppid, cmd: '' }));
  } catch {
    return [];
  }
}

/**
 * Report an intruder holding the backend's port, so a hijack is visible in the
 * logs even though it is now reapable.
 *
 * @param pid - Process about to be killed / kill 直前のプロセス
 */
function warnIfShadowingBackendPort(pid: number): void {
  if (process.platform !== 'win32') return;
  try {
    const out = execSync('netstat -aon', { stdio: 'pipe', timeout: 5000 }).toString();
    if (!parseListenerPids(out, BACKEND_PORT).includes(pid)) return;
    logger.warn(
      { pid },
      '[ProcessTracker] Reaping a process that was LISTENING on the backend port — ' +
        'it is not the backend, so it was shadowing it',
    );
  } catch {
    // Diagnostics only; never block a reap on this.
  }
}

/** The port the backend serves on. */
const BACKEND_PORT = 3001;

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
    writeFileSync(filepath, JSON.stringify(info, null, 2), 'utf-8');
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
        warnIfShadowingBackendPort(info.pid);

        logger.info({ pid: info.pid, role: info.role }, '[ProcessTracker] Killing zombie process');
        try {
          if (process.platform === 'win32') {
            // NOTE: Same PID-reuse guard as killProcessTreeSafely (2026-11-29).
            const named = namePidsWithTasklist([info.pid], (c) =>
              execSync(c, { stdio: 'pipe', timeout: 5000 }).toString(),
            );
            const { refused } = partitionKillTargets(named, [info.pid]);
            if (refused.length > 0) {
              logger.warn(
                { refused },
                '[ProcessTracker] Not killing — PID is not an agent process now',
              );
              unlinkSync(filepath);
              continue;
            }
            execSync(`taskkill /F /T /PID ${info.pid}`, { stdio: 'pipe', timeout: 5000 });
          } else {
            process.kill(info.pid, 'SIGKILL');
          }
          killedCount++;
        } catch (killError) {
          // NOTE: Kill failure likely means the process already exited — non-fatal
          logger.debug(
            { err: killError, pid: info.pid },
            '[ProcessTracker] Kill failed (process may have exited)',
          );
        }

        unlinkSync(filepath);
      } catch (fileError) {
        logger.warn({ err: fileError, file }, '[ProcessTracker] Invalid PID file, removing');
        try {
          unlinkSync(filepath);
        } catch {
          // ignore
        }
      }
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
 * Force-kill a process tree, enforcing the port-3001 protection.
 *
 * Used to reap an agent CLI process that lingered after its run completed
 * (on Windows, stdio 'close' does not guarantee the process exited, so a done
 * `claude --print` can stay resident as a zombie), and to tear down launched
 * app-under-test trees. On Windows the target set comes from a full process
 * snapshot, not just `taskkill /T` — a dead intermediate parent (e.g.
 * tauri-cli exiting while its BeforeDevCommand `pnpm dev` subtree keeps
 * running) breaks /T's live-link traversal and used to leak CPU-spinning dev
 * servers. Passing `workdir` (a `.worktrees` path) additionally sweeps
 * orphans reachable only by command-line match. NEVER kills a process
 * listening on port 3001 (the backend).
 *
 * @param pid - Root process ID of the tree / 終了対象ツリーのルートPID
 * @param opts.workdir - Launch cwd for orphan matching / 起動時の作業ディレクトリ
 * @param opts.knownTargets - Descendants captured earlier, while their parent
 *        links were still live; supplying them skips the fresh snapshot.
 *        / 事前に捕捉した子孫PID（指定時は再スナップショットを省略）
 * @returns true if a kill was issued / killを実行したら true
 */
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

export function killProcessTreeSafely(
  pid: number,
  opts: { workdir?: string; knownTargets?: Iterable<number> } = {},
): boolean {
  try {
    const targets = new Set<number>();
    if (isProcessAlive(pid)) targets.add(pid);
    // Descendants remembered by the caller BEFORE the grace period, while the
    // parent links still existed (see captureDescendants). Without these, a
    // survivor whose intermediate parent has since exited is unreachable.
    for (const t of opts.knownTargets ?? []) {
      if (t !== process.pid && isProcessAlive(t)) targets.add(t);
    }
    let snapshot: ProcessSnapshotEntry[] = [];
    if (needsProcessSnapshot(process.platform, opts)) {
      // Snapshot-based enumeration also catches subtrees whose live parent
      // link is gone; [] on enumeration failure degrades to plain /T below.
      snapshot = listWindowsProcessSnapshot();
      // Live agents (and their children) are spared from the workdir match.
      const spare = withDescendants(
        snapshot,
        liveRegisteredAgentPids().filter((p) => p !== pid),
      );
      for (const t of collectKillTargets(snapshot, pid, opts.workdir, spare)) targets.add(t);
    }
    if (targets.size === 0) return false;

    // One ancestry resolution per sweep, reusing the snapshot already taken.
    const protectedPids = backendProtectedPids(snapshot);
    for (const t of [...targets]) {
      if (protectedPids.has(t)) {
        logger.warn(
          { pid: t },
          '[ProcessTracker] Refusing to kill — it is the backend or an ancestor of it',
        );
        targets.delete(t);
        continue;
      }
      warnIfShadowingBackendPort(t);
    }
    if (targets.size === 0) return false;

    if (process.platform === 'win32') {
      // NOTE: A recorded PID can now belong to explorer.exe or a session svchost;
      // `taskkill /T` on it killed the desktop on 2026-11-27 and 2026-11-29.
      // Only agent-started executables may be a root (see safe-kill-targets).
      const named =
        snapshot.length > 0
          ? snapshot
          : namePidsWithTasklist(targets, (c) =>
              execSync(c, { stdio: 'pipe', timeout: 5000 }).toString(),
            );
      const { safe, refused } = partitionKillTargets(named, targets);
      if (refused.length > 0) {
        logger.warn({ pid, refused }, '[ProcessTracker] Refusing to kill non-agent processes');
      }
      if (safe.length === 0) return false;
      targets.clear();
      for (const t of safe) targets.add(t);
      // /T still covers children spawned after the snapshot; the explicit
      // /PID list covers members /T cannot reach through dead parents.
      const pidArgs = [...targets].map((t) => `/PID ${t}`).join(' ');
      execSync(`taskkill /F /T ${pidArgs}`, { stdio: 'pipe', timeout: 15_000 });
    } else {
      for (const t of targets) process.kill(t, 'SIGKILL');
    }
    logger.info({ pid, killed: [...targets] }, '[ProcessTracker] Reaped lingering process tree');
    return true;
  } catch (err) {
    // Most failures mean the process already exited between the check and kill.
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
