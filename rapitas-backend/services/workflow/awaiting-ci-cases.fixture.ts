/**
 * awaiting-ci-cases.fixture
 *
 * One case table for "is this task waiting for CI?", applied to every reader (card display,
 * slot scheduling, claim) so they cannot drift apart again (task 1823). Test-only data.
 */

/** One task history: the causes recorded after the required-merge hold, oldest first. */
export interface AwaitingCiCase {
  name: string;
  /** Causes written after `verify_awaiting_required_merge`. */
  after: string[];
  /** Whether the task still counts as waiting for CI. */
  expected: boolean;
  /** Full history to seed instead of the hold plus `after` (empty = no transitions at all). */
  history?: string[];
}

/**
 * The causes to seed for a case, oldest first.
 *
 * @param c - Case from the table. / ケース
 * @returns Causes in creation order. / 作成順の cause 列
 */
export function historyOf(c: AwaitingCiCase): string[] {
  return c.history ?? ['verify_awaiting_required_merge', ...c.after];
}

export const AWAITING_CI_CASES: AwaitingCiCase[] = [
  { name: 'hold only', after: [], expected: true },
  { name: 'inherited hold is latest', after: ['auto_merge_ci_inherited_hold'], expected: true },
  {
    name: 'update-branch attempt is latest',
    after: ['auto_merge_update_branch_attempted'],
    expected: true,
  },
  { name: 'env-failure rerun is latest', after: ['auto_merge_env_failure_rerun'], expected: true },
  { name: 'cancelled rerun is latest', after: ['auto_merge_cancelled_rerun'], expected: true },
  {
    name: 'record-only and continuing mixed',
    after: ['auto_merge_held', 'auto_merge_env_failure_rerun', 'auto_merge_held'],
    expected: true,
  },
  { name: 'no transitions at all', after: [], history: [], expected: false },
  {
    name: 'continuing records without any hold',
    after: [],
    history: ['auto_merge_ci_inherited_hold', 'auto_merge_cancelled_rerun'],
    expected: false,
  },
  {
    name: 'several continuing records in a row',
    after: [
      'auto_merge_ci_inherited_hold',
      'auto_merge_update_branch_attempted',
      'auto_merge_env_failure_rerun',
      'auto_merge_cancelled_rerun',
    ],
    expected: true,
  },
  { name: 'blocked is latest', after: ['auto_merge_blocked'], expected: false },
  { name: 'exhausted is latest', after: ['auto_merge_exhausted'], expected: false },
  { name: 'conflict filed is latest', after: ['auto_merge_conflict_filed'], expected: false },
  {
    name: 'blocked after a continuing record',
    after: ['auto_merge_cancelled_rerun', 'auto_merge_blocked'],
    expected: false,
  },
  {
    name: 'continuing record after a stuck one',
    after: ['auto_merge_exhausted', 'auto_merge_cancelled_rerun'],
    expected: false,
  },
  { name: 'repair is latest', after: ['ci_repair'], expected: false },
  {
    name: 'repair then continuing record',
    after: ['ci_repair', 'auto_merge_ci_inherited_hold'],
    expected: false,
  },
];
