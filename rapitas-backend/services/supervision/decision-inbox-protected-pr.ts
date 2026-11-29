/**
 * Decision inbox: protected-path PRs
 *
 * Open PRs — auto-created or registered by hand — tied to a task, whose
 * changed files include a protected path (a gate, a CI workflow, a hook) and
 * that no person has approved on the current head. Merging those is a human call.
 */
import { createLogger } from '../../config/logger';
import { protectedFilesAwaitingDecision } from './decision-inbox-pr-state';
import type { DecisionItem, InboxStore, PrCandidate, PrStateFetcher } from './decision-inbox-types';

export { matchProtectedPaths } from './decision-inbox-pr-state';

const logger = createLogger('decision-inbox-protected-pr');

/** Same PR seen through both link paths counts once; a different PR of the same task does not. */
function dedupe(candidates: PrCandidate[]): PrCandidate[] {
  const seen = new Map<string, PrCandidate>();
  for (const c of candidates) {
    const key = `${c.taskId}|${c.integrationId}|${c.prNumber}`;
    if (!seen.has(key)) seen.set(key, c);
  }
  return [...seen.values()].sort(
    (a, b) => a.taskId - b.taskId || a.integrationId - b.integrationId || a.prNumber - b.prNumber,
  );
}

/**
 * Collect open PRs that touch protected paths and still wait on a person.
 *
 * @param store - Inbox read store / 読み取りストア
 * @param fetchState - PR state lookup (gh in production) / PR状態取得
 * @returns Items with their PR rows, plus the tasks whose PR could not be judged / 項目・PR行・判定不能タスク
 */
export async function collectProtectedPathPrs(
  store: InboxStore,
  fetchState: PrStateFetcher,
): Promise<{
  items: DecisionItem[];
  /** The PR rows behind `items`, one each, for the DB count. */
  prs: Array<{ integrationId: number; prNumber: number }>;
  unknownTaskIds: Set<number>;
}> {
  const items: DecisionItem[] = [];
  const prs: Array<{ integrationId: number; prNumber: number }> = [];
  const unknownTaskIds = new Set<number>();
  for (const pr of dedupe(await store.findOpenPrCandidates())) {
    let hit: string[];
    try {
      hit = protectedFilesAwaitingDecision(await fetchState(pr));
    } catch (err) {
      // Unknown is not "no protected files": the task keeps any exclusion it has.
      logger.warn(
        { err, prNumber: pr.prNumber, taskId: pr.taskId },
        'PR lookup failed — not judged',
      );
      unknownTaskIds.add(pr.taskId);
      continue;
    }
    if (hit.length === 0) continue;
    prs.push({ integrationId: pr.integrationId, prNumber: pr.prNumber });
    items.push({
      taskId: pr.taskId,
      kind: 'protectedPathPr',
      summary: `PR #${pr.prNumber} が保護パスを変更: ${hit.join(', ')}`,
      recommended: '',
      recommendedReason: '',
    });
  }
  return { items, prs, unknownTaskIds };
}
