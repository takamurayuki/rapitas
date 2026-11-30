/**
 * Decision inbox
 *
 * Gathers the decisions only a person can make into one list. Reads only;
 * excluding the tasks from auto-run is decision-inbox-exclusion.ts.
 */
import { collectBudgetHalts } from './decision-inbox-budget';
import { collectProtectedPathPrs } from './decision-inbox-protected-pr';
import { collectSecuritySpecs } from './decision-inbox-security';
import { collectSpecDecisions } from './decision-inbox-spec';
import {
  DECISION_KINDS,
  MAX_INBOX_ROWS,
  type DecisionCollection,
  type DecisionItem,
  type DecisionKind,
  type DecisionList,
  type InboxStore,
  type PrStateFetcher,
} from './decision-inbox-types';

/**
 * Every pending human decision, uncapped — the set the sync acts on.
 *
 * Every count is a DB `count` over the records the collectors classified —
 * the PR rows, question files and tasks behind the items (every candidate,
 * never only the displayed ones). 印付きの質問は1問1件とし、同じ質問内の
 * 複数の印は重複計上しない。同じファイル内の別の質問はそれぞれ数える。
 *
 * @param store - Inbox read store / 読み取りストア
 * @param fetchState - PR state lookup / PR状態取得
 * @returns All items, per-kind counts and the tasks that could not be judged / 全項目・件数・判定不能
 */
export async function collectDecisions(
  store: InboxStore,
  fetchState: PrStateFetcher,
): Promise<DecisionCollection> {
  // NOTE: sequential, not Promise.all — when one read fails, Promise.all leaves the
  // others' later rejections unhandled, which the runtime reports as process-level errors.
  const prs = await collectProtectedPathPrs(store, fetchState);
  const specs = await collectSpecDecisions(store);
  const securities = await collectSecuritySpecs(store);
  const budgets = await collectBudgetHalts(store);
  const items = [...prs.items, ...specs, ...securities.titled, ...securities.questions, ...budgets];
  const ids = (list: DecisionItem[]) => [...new Set(list.map((i) => i.taskId))];
  // Counts are taken over the classified records, never through a separate DB filter.
  const counts: Record<DecisionKind, number> = {
    protectedPathPr: await store.countOpenPrs(prs.prs),
    specDecision: await store.countQuestionItems(specs.map((i) => i.taskId)),
    securitySpec:
      (await store.countTasksById(ids(securities.titled))) +
      (await store.countQuestionItems(securities.questions.map((i) => i.taskId))),
    budgetHalt: await store.countTasksById(ids(budgets)),
  };
  return { items, counts, unknownTaskIds: prs.unknownTaskIds };
}

/**
 * List every pending human decision for display: at most
 * {@link MAX_INBOX_ROWS} items per kind, with the full per-kind counts.
 *
 * @param store - Inbox read store / 読み取りストア
 * @param fetchState - PR state lookup / PR状態取得
 * @returns The items and a count per kind / 項目と種類別件数
 */
export async function listDecisions(
  store: InboxStore,
  fetchState: PrStateFetcher,
): Promise<DecisionList> {
  const { items, counts } = await collectDecisions(store, fetchState);
  const shown = DECISION_KINDS.flatMap((k) =>
    items.filter((i) => i.kind === k).slice(0, MAX_INBOX_ROWS),
  );
  return { items: shown, counts };
}
