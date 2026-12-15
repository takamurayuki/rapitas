/**
 * owner-watch
 *
 * Decides how the backend notices that whoever launched it is gone, and
 * cleans up its own descendants when that happens. Not responsible for the
 * graceful shutdown itself (server-main's handleProcessSignal).
 *
 * Two modes:
 * - owner: dev.js passes `RAPITAS_DEV_OWNER=<pid>:<birth>`. The owner is
 *   polled by identity, so a reused PID counts as gone. Added by task 1575:
 *   on 2026-11-27 dev.js was force-killed with its terminal and the backend,
 *   the agent worker and their children kept running with no owner, because
 *   the parent watch below only sees the `cmd.exe` shell between them.
 * - parent: no owner given (a hand-started `bun`). The previous direct-parent
 *   watch, unchanged, moved here from server-main.ts.
 */
import { createLogger } from '../../config/logger';
import {
  createOwnerWatch,
  knownPortOwners,
  listDescendants,
  readIdentity,
  readTable,
  readTableSync,
  takeOwnerFromEnv,
  verifiedKillSync,
} from '../../../scripts/process-kill/verified-kill.cjs';
import type {
  KillReport,
  KillRequest,
  OwnerIdentity,
  ProcessRow,
  ProcessTable,
} from '../../../scripts/process-kill/verified-kill.cjs';

const log = createLogger('owner-watch');

/** Side effects, injectable for tests. */
export interface OwnerWatchDeps {
  readIdentity: (pid: number) => Promise<{ birth: string; exe?: string } | null>;
  readTable: () => Promise<ProcessTable>;
  readTableSync: (timeoutMs: number) => ProcessTable;
  killSync: (request: KillRequest) => KillReport;
  auditUnavailable?: (table?: ProcessTable) => void;
  /** Interval scheduler; returns a cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** Register a synchronous exit hook (process.once('exit')). */
  onExit: (fn: () => void) => void;
  /** Probe the direct parent (signal 0); true while it exists. */
  parentAlive: (pid: number) => boolean;
}

function defaultSchedule(fn: () => void, ms: number): () => void {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}

const liveDeps: OwnerWatchDeps = {
  readIdentity,
  readTable: () => readTable({ withPort: true, timeoutMs: 15_000 }),
  readTableSync: (timeoutMs) => readTableSync({ withPort: true, timeoutMs }),
  killSync: (request) =>
    verifiedKillSync(request, { warn: (msg, detail) => log.warn({ detail }, msg) }),
  schedule: defaultSchedule,
  onExit: (fn) => process.once('exit', fn),
  parentAlive: (pid) => {
    try {
      // signal 0 only probes existence; it never actually signals the process.
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM = exists but not ours (alive); anything else (ESRCH) = gone.
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
};

function reportUnavailable(table?: ProcessTable): void {
  verifiedKillSync(
    {
      targets: [],
      source: 'backend:owner-exit',
      reason: '3001 の待受所有者を確認できません',
      requirePortOwners: true,
      table,
    },
    { warn: (msg, detail) => log.warn({ detail }, msg) },
  );
}

/** Which watch was started. */
export type WatchMode = 'owner' | 'parent' | 'none';

/**
 * Kill this process's remaining descendants by identity: those remembered
 * before the shutdown stopped the worker (their middle links are gone by now)
 * plus those reachable in a fresh table. Synchronous, for the exit hook.
 *
 * @param remembered - Descendants captured when the owner went away / 事前に取った子孫
 * @param deps - Side effects / 副作用
 * @returns Report, or null when there was nothing to kill / 結果
 */
export function killRememberedDescendants(
  remembered: Array<Pick<ProcessRow, 'pid' | 'birth' | 'exe'>>,
  deps: Pick<OwnerWatchDeps, 'readTableSync' | 'killSync' | 'auditUnavailable'> = liveDeps,
): KillReport | null {
  const deadlineMs = Date.now() + 4_000;
  let fresh: ProcessTable | undefined;
  try {
    fresh = deps.readTableSync(4_000);
  } catch {
    fresh = undefined;
  }
  if (!knownPortOwners(fresh)) {
    (deps.auditUnavailable ?? reportUnavailable)(fresh);
    return null;
  }
  const targets = new Map<number, { pid: number; birth: string; exe: string; spec: string }>();
  for (const d of remembered) targets.set(d.pid, { ...d, spec: 'remembered' });
  for (const d of listDescendants(fresh.rows, process.pid)) {
    if (!targets.has(d.pid)) targets.set(d.pid, { ...d, spec: 'descendant' });
  }
  for (const pid of fresh.portOwners) targets.delete(pid);
  if (targets.size === 0) return null;
  return deps.killSync({
    targets: [...targets.values()],
    strictBirth: true,
    requirePortOwners: true,
    deadlineMs,
    source: 'backend:owner-exit',
    reason: 'the owning dev.js is gone; cleaning up this backend’s descendants',
    timeoutMs: 4_000,
  });
}

/**
 * Start the owner watch (dev.js launch) or the direct-parent watch.
 *
 * @param opts.env - Environment holding RAPITAS_DEV_OWNER; it is removed so
 *        agents and worktree backends started later do not inherit it / 環境変数
 * @param opts.ppid - Direct parent pid / 直接の親
 * @param opts.skipParentWatch - CI/test: no parent watch / CI・テストでは親の見張りなし
 * @param opts.isShuttingDown - Whether a shutdown is already running / 停止中か
 * @param opts.shutdown - Graceful shutdown (handleProcessSignal) / 停止処理
 * @param deps - Side effects / 副作用
 * @returns The mode and a stop function / 種類と停止関数
 */
export function startOwnerOrParentWatch(
  opts: {
    env?: Record<string, string | undefined>;
    ppid: number;
    skipParentWatch: boolean;
    isShuttingDown: () => boolean;
    shutdown: (reason: string) => void | Promise<void>;
  },
  deps: OwnerWatchDeps = liveDeps,
): { mode: WatchMode; stop: () => void; owner?: OwnerIdentity } {
  const owner = takeOwnerFromEnv(opts.env ?? process.env);
  if (owner) {
    const watch = createOwnerWatch({
      owner,
      readIdentity: deps.readIdentity,
      // NOTE: the OS probe answers most ticks; the PowerShell table read runs
      // only to confirm the birth now and then (2026-12-07 CPU reduction).
      isAlive: deps.parentAlive,
      schedule: deps.schedule,
      onGone: async (reason) => {
        if (opts.isShuttingDown()) return;
        log.warn({ owner, reason }, 'Owning dev.js is gone — shutting down and cleaning up');
        // Capture BEFORE the shutdown stops the worker: afterwards its
        // children's parent link points at nothing and cannot be walked.
        let table: ProcessTable | undefined;
        try {
          table = await deps.readTable();
        } catch {}
        if (!knownPortOwners(table)) {
          (deps.auditUnavailable ?? reportUnavailable)(table);
          return;
        }
        const remembered = listDescendants(table.rows, process.pid).filter(
          (item) => !table.portOwners.includes(item.pid),
        );
        // Runs on every exit path, including the 8 s force-exit timer.
        deps.onExit(() => {
          killRememberedDescendants(remembered, deps);
        });
        await opts.shutdown('owner-exit');
      },
    });
    log.info({ owner }, 'Watching the owning dev.js');
    return { mode: 'owner', stop: watch.stop, owner };
  }
  if (!opts.ppid || opts.ppid <= 1 || opts.skipParentWatch) return { mode: 'none', stop: () => {} };
  let cancel = () => {};
  cancel = deps.schedule(() => {
    if (deps.parentAlive(opts.ppid) || opts.isShuttingDown()) return;
    cancel();
    log.warn(
      `Parent process ${opts.ppid} exited — initiating graceful shutdown to avoid zombie sockets`,
    );
    void opts.shutdown('parent-exit');
  }, 3000);
  return { mode: 'parent', stop: () => cancel() };
}
