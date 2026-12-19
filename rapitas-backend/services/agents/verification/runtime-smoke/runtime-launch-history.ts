/**
 * runtime-smoke/runtime-launch-history
 *
 * Durable record of the processes (and lock files) a runtime launch created for
 * a worktree, kept in `<worktree>/.agent-pids/runtime-launch-history.dat`. It
 * is separate from the ownership registry on purpose: removing a registry entry
 * must not erase the proof that a leftover process was started by us. This is
 * the ONLY evidence stale cleanup may use to stop a process. Not responsible
 * for deciding what to stop, or for file access (runtime-launch-history-file).
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import { normalizeForMatch, tokenizeCommandLine } from './runtime-command-match';
import type { RuntimeProcessIdentity } from './runtime-process-identity';
import { readRuntimeProcessSnapshot } from './runtime-process-snapshot';
import {
  launchHistoryPath,
  legacyLaunchHistoryPath,
  mergeHistories,
  readAll,
  readLegacy,
  updateAll,
  type LaunchHistoryDependencies,
  type LaunchRecord,
} from './runtime-launch-history-file';
import { createLogger } from '../../../../config/logger';

const log = createLogger('runtime-smoke:launch-history');

export { launchHistoryPath };
export type { LaunchHistoryDependencies, LaunchRecord };

/** Newest records kept per worktree. */
export const MAX_HISTORY_PER_WORKDIR = 50;
/** Dead records older than this are dropped first when trimming. */
const DEAD_RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface LaunchHistoryOptions {
  fixedPorts?: number[];
  deps?: Partial<LaunchHistoryDependencies>;
}

const defaults: LaunchHistoryDependencies = {
  read: (path) => readFile(path, 'utf8'),
  mkdir: async (path) => {
    await mkdir(path, { recursive: true });
  },
  write: (path, content) => writeFile(path, content, { flag: 'wx' }),
  rename,
  unlink,
  snapshot: readRuntimeProcessSnapshot,
  now: Date.now,
};

/**
 * Move a history left under the old `.json` name into the current file. Does
 * nothing, and creates nothing, without such a file. Never throws.
 *
 * @param workdir - Worktree root / worktree ルート
 */
export async function migrateLaunchHistory(
  workdir: string,
  dependencies: Partial<LaunchHistoryDependencies> = {},
): Promise<void> {
  const deps = { ...defaults, ...dependencies };
  try {
    const legacy = await readLegacy(legacyLaunchHistoryPath(workdir), deps);
    if (!legacy.removable) return;
    await updateAll(workdir, (entries) => trim(entries, deps), deps);
  } catch (error) {
    log.warn({ err: error, workdir }, '[launch-history] legacy history not migrated — kept');
  }
}

/**
 * Read a worktree's launch records. A missing, corrupt or unreadable file is
 * "no evidence": it contributes nothing and nothing may be stopped on its basis.
 *
 * @param workdir - Worktree root / worktree ルート
 * @returns Records belonging to this worktree / この worktree の記録
 */
export async function readLaunchHistory(
  workdir: string,
  dependencies: Partial<LaunchHistoryDependencies> = {},
): Promise<LaunchRecord[]> {
  const deps = { ...defaults, ...dependencies };
  await migrateLaunchHistory(workdir, deps);
  // NOTE: Legacy first: a migration finishing between the two reads moves the
  // records into the file read second, never out of sight.
  const legacy = await readLegacy(legacyLaunchHistoryPath(workdir), deps);
  const current = await readAll(launchHistoryPath(workdir), deps).catch((error) => {
    log.warn({ err: error, workdir }, '[launch-history] unreadable — treated as no evidence');
    return [];
  });
  const mine = normalizeForMatch(workdir);
  return mergeHistories(legacy.entries, current).filter((r) => r.workdir === mine);
}

async function trim(
  records: LaunchRecord[],
  deps: LaunchHistoryDependencies,
): Promise<LaunchRecord[]> {
  if (records.length <= MAX_HISTORY_PER_WORKDIR) return records;
  const old = records.filter((r) => deps.now() - Date.parse(r.recordedAt) > DEAD_RECORD_TTL_MS);
  if (old.length > 0) {
    try {
      const { processes } = await deps.snapshot();
      const dead = new Set(
        old
          .filter((r) => !processes.some((p) => p.pid === r.pid && p.birth === r.birth))
          .map((r) => r.key),
      );
      // 死亡済みの古い記録を優先し、残る記録は新しい順で50件まで保持する。
      records = [
        ...records.filter((r) => dead.has(r.key)),
        ...records.filter((r) => !dead.has(r.key)),
      ];
    } catch (error) {
      log.warn({ err: error }, '[launch-history] 死亡確認不可のため最新50件で制限');
    }
  }
  return records.slice(-MAX_HISTORY_PER_WORKDIR);
}

async function upsert(
  workdir: string,
  added: LaunchRecord[],
  deps: LaunchHistoryDependencies,
): Promise<boolean> {
  try {
    await updateAll(
      workdir,
      async (entries) => {
        // A later `observed` sighting must not demote the spawned root of the same process.
        const roots = new Set(entries.filter((e) => e.role === 'root').map((e) => e.key));
        const fresh = added.filter((r) => !(r.role === 'observed' && roots.has(r.key)));
        const keys = new Set(fresh.map((r) => r.key));
        return trim([...entries.filter((e) => !keys.has(e.key)), ...fresh], deps);
      },
      deps,
    );
    return true;
  } catch (error) {
    // A lost record only means a later cleanup stops less — the safe direction.
    log.warn(
      { err: error, workdir },
      '[launch-history] write failed — leftovers will not be cleaned',
    );
    return false;
  }
}

/**
 * Record live processes this launch created or observed.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param identities - Processes with PID, birth and command / プロセス身元
 * @param role - `root` for the spawned process, `observed` for the rest / 役割
 * @returns False when the write failed / 書き込み成功か
 */
export function recordLaunchProcesses(
  workdir: string,
  identities: RuntimeProcessIdentity[],
  role: 'root' | 'observed',
  options: LaunchHistoryOptions = {},
): Promise<boolean> {
  const deps = { ...defaults, ...options.deps };
  const at = new Date(deps.now()).toISOString();
  return upsert(
    workdir,
    identities.map((p) => ({
      key: `process:${p.pid}:${p.birth}`,
      kind: 'process',
      workdir: normalizeForMatch(workdir),
      pid: p.pid,
      birth: p.birth,
      exe: p.exe,
      role,
      command: p.command,
      argv: tokenizeCommandLine(p.command),
      ...(options.fixedPorts ? { fixedPorts: [...new Set(options.fixedPorts)] } : {}),
      recordedAt: at,
    })),
    deps,
  );
}

/**
 * Record the process holding a runtime lock file, with the birth it had when
 * the lock was created (read right after readiness — the only point at which
 * the lock exists and its holder is known).
 *
 * @param workdir - Worktree root / worktree ルート
 * @param lock - Lock file path and its holder / ロックと持ち主
 * @returns False when the write failed / 書き込み成功か
 */
export function recordLaunchLock(
  workdir: string,
  lock: { path: string; pid: number; birth: string },
  options: LaunchHistoryOptions = {},
): Promise<boolean> {
  const deps = { ...defaults, ...options.deps };
  return upsert(
    workdir,
    [
      {
        key: `lock:${normalizeForMatch(lock.path)}`,
        kind: 'lock',
        workdir: normalizeForMatch(workdir),
        pid: lock.pid,
        birth: lock.birth,
        role: 'lock',
        command: '',
        argv: null,
        lockPath: lock.path,
        recordedAt: new Date(deps.now()).toISOString(),
      },
    ],
    deps,
  );
}
