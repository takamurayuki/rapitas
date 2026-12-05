/**
 * Decision inbox exclusion
 *
 * Takes tasks that are waiting for a person out of auto-run, and puts back
 * only the exclusions the inbox itself still owns. A person's own
 * `autoRunExcluded` is never touched: ownership is carried by the inbox's
 * marks (decision-inbox-ownership.ts), and every flag change is written in
 * one transaction with its mark by the {@link ExclusionStore}.
 */
import { createLogger } from '../../config/logger';
import type {
  DecisionCollection,
  DecisionItem,
  ExclusionStore,
  PrStateFetcher,
} from './decision-inbox-types';

const logger = createLogger('decision-inbox-exclusion');

/**
 * Exclude the inbox's tasks from auto-run, recording each exclusion it set.
 * A task already excluded (by a person, or by an earlier pass) gets no mark.
 *
 * @param items - Current inbox items / 現在の項目
 * @param store - Exclusion store / 除外ストア
 * @returns Task ids newly excluded by this call / 今回除外したタスクID
 */
export async function applyInboxExclusions(
  items: DecisionItem[],
  store: ExclusionStore,
): Promise<number[]> {
  const applied: number[] = [];
  const ids = [...new Set(items.map((i) => i.taskId))].sort((a, b) => a - b);
  for (const taskId of ids) {
    const kinds = [...new Set(items.filter((i) => i.taskId === taskId).map((i) => i.kind))];
    if (await store.exclude(taskId, kinds)) applied.push(taskId);
  }
  if (applied.length > 0) logger.info({ applied }, 'inbox excluded tasks from auto-run');
  return applied;
}

/**
 * Put back an exclusion the inbox owns, once the decision is made.
 *
 * @param taskId - Task whose decision is done / 判断が済んだタスク
 * @param store - Exclusion store / 除外ストア
 * @param reason - Why it is released / 復帰理由
 * @param fetchState - PR lookup for the store's pre-release re-check (task 1537 verify, F1) / PR状態取得
 * @returns True only when this call cleared an inbox-owned exclusion / 受付箱の除外を戻した場合のみ true
 */
export async function releaseInboxExclusion(
  taskId: number,
  store: ExclusionStore,
  reason = 'decided',
  fetchState?: PrStateFetcher,
): Promise<boolean> {
  let expected: string | undefined;
  if (fetchState && store.confirmReleasable) {
    // The collection this release is based on may be stale: re-judge the PRs now.
    const material = await store.confirmReleasable(taskId, fetchState);
    if (material == null) return false;
    expected = material;
  }
  const cleared = await store.releaseIfOwned(taskId, reason, expected);
  if (cleared) logger.info({ taskId, reason }, 'inbox released its auto-run exclusion');
  return cleared;
}

/**
 * Release every inbox-owned exclusion whose task has no decision left: the
 * question was answered, the PR was approved / merged / closed, or the halt
 * was lifted. A task whose PR could not be judged this pass keeps its exclusion.
 *
 * @param collection - The uncapped inbox / 全項目
 * @param store - Exclusion store / 除外ストア
 * @param fetchState - PR lookup for the pre-release re-check / PR状態取得
 * @returns Task ids released / 戻したタスクID
 */
export async function reconcileInboxExclusions(
  collection: Pick<DecisionCollection, 'items' | 'unknownTaskIds'>,
  store: ExclusionStore,
  fetchState?: PrStateFetcher,
): Promise<number[]> {
  const stillPending = new Set(collection.items.map((i) => i.taskId));
  const released: number[] = [];
  for (const taskId of await store.listOwnedTaskIds()) {
    if (stillPending.has(taskId) || collection.unknownTaskIds.has(taskId)) continue;
    if (await releaseInboxExclusion(taskId, store, 'decided', fetchState)) released.push(taskId);
  }
  return released;
}
