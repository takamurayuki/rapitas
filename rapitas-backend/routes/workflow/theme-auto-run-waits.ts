/**
 * theme-auto-run-waits
 *
 * The waiting lists of GET /themes/:id/auto-run: tasks that hold no slot while they wait for CI
 * (task 1570) or for a plan approval (task 1738). Not a route module of its own.
 */
import { listAwaitingApproval } from '../../services/workflow/awaiting-approval-lookup';
import { listDisplayAwaitingCi } from '../../services/workflow/awaiting-ci-display';

/**
 * Load both lists, without the tasks that still hold a slot.
 *
 * @param themeId - Theme / テーマID
 * @param state - Auto-run status and head task / 自動実行の状態と先頭タスク
 * @param companionIds - Companion slot tasks / 同伴の枠のタスク
 * @returns `awaitingCi` and `awaitingApproval` / CI待ちと承認待ち
 */
export async function loadThemeWaits(
  themeId: number,
  state: { status: string; currentTaskId: number | null },
  companionIds: number[],
) {
  // An idle theme holds no slot, so a currentTaskId left over from before must not hide its task.
  const heldIds = new Set(state.status === 'idle' ? [] : [state.currentTaskId, ...companionIds]);
  // Paused or stopping is exactly when a held head task must show why it waits (task 2074).
  const ciHeldIds = state.status === 'running' ? heldIds : new Set<number | null>();
  const free = <T extends { taskId: number }>(entries: T[], held: Set<number | null>) =>
    entries.filter((e) => !held.has(e.taskId));
  return {
    awaitingCi: free(await listDisplayAwaitingCi(themeId), ciHeldIds),
    awaitingApproval: free(await listAwaitingApproval(themeId), heldIds),
  };
}
