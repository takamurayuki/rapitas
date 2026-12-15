/**
 * OrganizeGuard
 *
 * The in-process "a run is in progress" guard of the folder organizer
 * (nav78 §3.5 重複防止), one per workspace, shared by every trigger: the
 * manual route answers 409 `organize_running` when it cannot take it, and
 * the scheduled step (organize-scheduled) skips the workspace for that tick
 * (no run record) through the same `tryStartOrganize`.
 *
 * Scope is this process only — the backend runs as one process (the desktop
 * app starts one backend). Two processes on one database are not covered;
 * there the per-note conditional write still keeps a person's placement and
 * turns a double move into a skipped one.
 *
 * Not responsible for the run itself — see organize-run.
 */

/** Workspaces with a run in progress in this process ('null' = NULL partition). */
const running = new Set<string>();

const keyOf = (workspaceId: number | null): string => String(workspaceId);

/** A manual run was asked for while one is in progress in the same workspace. */
export class OrganizeRunningError extends Error {
  readonly code = 'organize_running';
  constructor(readonly workspaceId: number | null) {
    super(`a folder organize run is already in progress for workspace ${String(workspaceId)}`);
    this.name = 'OrganizeRunningError';
  }
}

/**
 * Take the workspace's guard if it is free.
 *
 * @param workspaceId - The workspace (null = NULL partition) / ワークスペース
 * @returns A release function, or null when a run is already in progress / 解放関数（実行中なら null）
 */
export function tryStartOrganize(workspaceId: number | null): (() => void) | null {
  const key = keyOf(workspaceId);
  if (running.has(key)) return null;
  running.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running.delete(key);
  };
}

/**
 * Whether a run is in progress for the workspace in this process.
 *
 * @param workspaceId - The workspace (null = NULL partition) / ワークスペース
 * @returns true while a run holds the guard / 実行中なら true
 */
export function isOrganizeRunning(workspaceId: number | null): boolean {
  return running.has(keyOf(workspaceId));
}

/**
 * Run `fn` under the workspace's guard, or refuse.
 *
 * @param workspaceId - The workspace (null = NULL partition) / ワークスペース
 * @param fn - The run / 実行本体
 * @returns What `fn` returned / fn の戻り値
 * @throws {OrganizeRunningError} when a run is already in progress / 実行中のとき
 */
export async function withOrganizeGuard<T>(
  workspaceId: number | null,
  fn: () => Promise<T>,
): Promise<T> {
  const release = tryStartOrganize(workspaceId);
  if (!release) throw new OrganizeRunningError(workspaceId);
  try {
    return await fn();
  } finally {
    release();
  }
}
