/** Keep timed-out auxiliary CLI trees visible until their observed processes exit. */
import type { ChildProcess } from 'child_process';
import { captureDescendants } from '../../services/agents/process-tree-kill';
import {
  killProcessTreeSafely,
  registerProcess,
  unregisterProcess,
} from '../../services/agents/agent-process-tracker';
import type { ProcessIdentity } from '../../../scripts/process-kill/verified-kill.cjs';
import { getSpawnIdentity } from '../../../scripts/process-kill/verified-kill.cjs';

type CleanupDependencies = {
  capture: (pid: number, root: ProcessIdentity | null) => ProcessIdentity[];
  kill: (pid: number, targets: ProcessIdentity[], root: ProcessIdentity | null) => void;
  alive: (pid: number) => boolean;
  /** Register a pid in the PID-file tracker, with its identity when known. */
  track: (pid: number, identity?: ProcessIdentity) => void;
  untrack: (pid: number) => void;
  /** The spawn record associated with this child object, even after exit. */
  rootIdentity?: (child: Pick<ChildProcess, 'pid'>) => ProcessIdentity | null;
};

/** Retain failed cleanup across calls; a new request must not overlap survivors. */
export function createAuxCliCleanup(deps: CleanupDependencies) {
  const pending = new Set<number>();
  const survivors = () => {
    for (const pid of pending) {
      if (!deps.alive(pid)) {
        deps.untrack(pid);
        pending.delete(pid);
      }
    }
    return [...pending];
  };
  return {
    assertReady() {
      const live = survivors();
      if (live.length)
        throw new Error(`Auxiliary CLI cleanup pending for PIDs: ${live.join(', ')}`);
    },
    stop(
      child: Pick<ChildProcess, 'pid' | 'kill'> &
        Partial<Pick<ChildProcess, 'exitCode' | 'signalCode'>>,
    ): boolean {
      if (typeof child.pid !== 'number') {
        child.kill();
        return true;
      }
      const root = deps.rootIdentity?.(child) ?? null;
      // Capture before killing the shell, while descendant parent links exist.
      pending.add(child.pid);
      deps.track(child.pid, root ?? undefined);
      // NOTE: Descendants are registered with their birth (task 1575), so a
      // later PID-file cleanup kills them only while the PID is still theirs.
      const targets = deps.capture(child.pid, root);
      for (const target of targets) {
        pending.add(target.pid);
        deps.track(target.pid, target);
      }
      deps.kill(child.pid, targets, root);
      if (deps.rootIdentity && !root && child.exitCode == null && child.signalCode == null)
        child.kill('SIGKILL');
      return survivors().length === 0;
    },
  };
}

export const auxCliCleanup = createAuxCliCleanup({
  capture: (pid, root) => captureDescendants(pid, undefined, root),
  kill: (pid, targets, rootIdentity) => {
    killProcessTreeSafely(pid, { knownTargets: targets, rootIdentity });
  },
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  },
  track: (pid, identity) =>
    registerProcess({
      pid,
      role: 'cli-agent',
      parentPid: process.pid,
      startedAt: new Date().toISOString(),
      ...(identity?.birth ? { birth: identity.birth, exe: identity.exe } : {}),
    }),
  untrack: unregisterProcess,
  rootIdentity: (child) => getSpawnIdentity(child)?.identity ?? null,
});

/**
 * Track an aux CLI child in the shared process tracker (concern #1284), so the
 * task-boundary restart's "0 live aux CLI children" gate also covers it.
 *
 * NOTE: Lives here (not in a new module) because this file already holds the
 * baselined utils→services edge to the tracker; a new importer would add an
 * import-graph violation. The Claude provider keeps its own copy.
 *
 * @param child - Spawned CLI process / 起動した CLI プロセス
 * @returns Idempotent untrack callback / 冪等な登録解除関数
 */
export function trackAuxCliChild(child: Pick<ChildProcess, 'pid'>): () => void {
  const pid = child.pid;
  if (typeof pid !== 'number') return () => {};
  registerProcess({
    pid,
    role: 'cli-agent',
    startedAt: new Date().toISOString(),
    parentPid: process.pid,
  });
  let untracked = false;
  return () => {
    if (untracked) return;
    untracked = true;
    unregisterProcess(pid);
  };
}
