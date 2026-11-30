/**
 * process-reap/reap-process-tree
 *
 * Chooses the processes of one lingering agent tree and stops them through the
 * identity-verified kill, limited to executables agents start. Split out of
 * agent-process-tracker.ts (task 1641). Not responsible for PID file cleanup.
 */
import { existsSync, readdirSync } from 'fs';
import { createLogger } from '../../../config/logger';
import {
  listWindowsProcessSnapshot,
  collectKillTargets,
  verifiedWalkRoot,
  withDescendants,
} from '../process-tree-kill';
import {
  backendProtectedPids,
  warnIfShadowingBackendPort,
} from '../agent-process-tracker-protection';
import { partitionKillTargets } from '../safe-kill-targets';
import { killVerifiedSync, spawnIdentity, type ProcessIdentity } from '../process-kill/verified-kill';
import { PID_DIR, isProcessAlive } from './pid-files';

// NOTE: Same logger name as the tracker, so existing log queries keep matching.
const logger = createLogger('agent-process-tracker');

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
 * never taken. On Windows only executables agents start are killed, whichever
 * table read succeeded. Never kills the backend or its ancestors.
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
    // NOTE: [] on enumeration failure; the table is read again before the kill,
    // and nothing is stopped if that fails too.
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
