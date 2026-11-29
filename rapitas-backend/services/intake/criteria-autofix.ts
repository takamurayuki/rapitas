/**
 * criteria-autofix
 *
 * The first layer of the check before a task starts (#1561): writing
 * mistakes that failed runs have proven costly are rewritten into a fixed
 * form, with no person and no model call. Only rules with a record behind
 * them belong here — anything less certain goes to the AI review and earns
 * its way in by being right there (docs/design/task-spec-writing.md).
 *
 * | rule | record | rewrite |
 * | unreachable | #1280, #1283 looped verify forever | kept, with the check for its kind added |
 * | whole_suite | #1498, #1542 | narrowed to the tests the change touches |
 * | no_unchanged_route | #1244 stopped after 6 repairs | the "nothing to change" ending added |
 *
 * Pure. Not responsible for writing the result (`intake-criteria-check.ts`).
 */
import {
  findCriterionIssues,
  findSpecIssues,
  replaceWholeTestDemand,
  reachableCheckClause,
  CHECK_CLAUSE_MARKER,
} from '../assistant/criteria-rules';

// NOTE: Removed the move to a "handoff" section (HANDOFF_CRITERION, handoffs,
// withHandoff): it silently dropped the core criteria of 1599 and 1600.

/** Added to a report-shaped task with no ending for "nothing needs changing". */
export const UNCHANGED_ROUTE_CRITERION =
  '直す必要がないと分かった場合は、verify.md に「## 結論: 修正不要」とその根拠を書いて完了とする';

// NOTE: The old clause said "every test that passed before still passes",
// which 1542's verifier read as "run the whole suite before and after" — a
// thousand files four at a time, with hung runs piling up (2026-11-28).
const BASELINE_CLAUSE =
  '（変更したファイルのテストと、変更したファイルを直接 import しているテストファイルが通ればよい。比較は、そのうち変更前からあるテストファイルを変更前のコードで1回だけ実行して行い、ディレクトリ全体やスイート全体は実行しない。変更前から落ちているテストは、件数と原因を verify.md に書く）';

/**
 * A criterion that names a test as its check is reachable, whatever it says
 * about CI, push or merge.
 *
 * NOTE: Without this, the unreachable rule moved the core criteria of 1599
 * and 1600 to the handoff because they described CI and merge behaviour —
 * each was checked by a test (2026-11-28).
 */
const NAMES_A_TEST =
  /テストで(示|確か|確認)|ユニットテスト|差し替えたテスト|\.test\.(ts|tsx|cjs|mjs|js)/;

/** One rewrite, for the record and the person. */
export interface CriteriaFix {
  rule: 'unreachable' | 'whole_suite' | 'no_unchanged_route';
  before: string | null;
  after: string | null;
}

/** What {@link autoFixCriteria} reads. */
export interface AutoFixInput {
  title: string;
  description: string | null;
  acceptanceCriteria: string[];
  deliverable?: string | null;
}

/** The rewritten criteria and each change. */
export interface AutoFixResult {
  acceptanceCriteria: string[];
  changes: CriteriaFix[];
}

function scopeTestCriterion(text: string): string {
  if (!findCriterionIssues(text, 'jury').some((i) => i.code === 'whole_suite')) return text;
  const replaced = replaceWholeTestDemand(text);
  return replaced !== text ? replaced : `${text}${BASELINE_CLAUSE}`;
}

/**
 * Narrow every criterion that asks a whole suite to pass to the tests the
 * change touches; the others are returned as given. Idempotent.
 *
 * @param criteria - Acceptance criteria / 受け入れ条件
 * @returns The criteria with the scoped wording / 範囲を限った受け入れ条件
 */
export function scopeTestCriteria(criteria: readonly string[]): string[] {
  return criteria.map(scopeTestCriterion);
}

/**
 * Rewrite the evidence-backed mistakes in a task's acceptance criteria.
 * No criterion is removed.
 *
 * @param spec - Title, description and the acceptance criteria / タスクの仕様
 * @returns The fixed criteria and the changes / 修正結果
 */
export function autoFixCriteria(spec: AutoFixInput): AutoFixResult {
  const out: string[] = [];
  const changes: CriteriaFix[] = [];

  for (const text of spec.acceptanceCriteria) {
    let next = scopeTestCriterion(text);
    if (next !== text) changes.push({ rule: 'whole_suite', before: text, after: next });
    // Judged on the original text: the clause added above must not decide it.
    const unreachable = findCriterionIssues(text, 'jury').some((i) => i.code === 'unreachable');
    if (unreachable && !NAMES_A_TEST.test(text) && !text.includes(CHECK_CLAUSE_MARKER)) {
      const before = next;
      next = `${before}${reachableCheckClause(text)}`;
      changes.push({ rule: 'unreachable', before, after: next });
    }
    out.push(next);
  }

  const specIssues = findSpecIssues({
    title: spec.title,
    description: spec.description,
    acceptanceCriteria: out,
    deliverable: spec.deliverable,
  });
  if (specIssues.some((i) => i.code === 'no_unchanged_route')) {
    out.push(UNCHANGED_ROUTE_CRITERION);
    changes.push({ rule: 'no_unchanged_route', before: null, after: UNCHANGED_ROUTE_CRITERION });
  }
  return { acceptanceCriteria: out, changes };
}
