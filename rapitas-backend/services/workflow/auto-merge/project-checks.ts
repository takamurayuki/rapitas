/**
 * project-checks
 *
 * Recognises a red CI on a PR whose repository shares no check name with this
 * app's own quality gates. Only ever turns "cannot tell" into "failed": it is
 * NOT responsible for, and never used for, deciding that a PR may merge.
 *
 * Why: the blocking names come from this repository's quality-gates.json, so
 * another project's failed check was read as "no CI reported" and waited for
 * until the CI timeout parked the PR, without one repair (tsunagu PR #78,
 * check `verify`, 2026-12-20).
 */
import type { PrCheck } from '../auto-merge-checks';
import { readRequiredCheckNames } from './project-required-checks';

/** none: not a project CI failure; unreadable: ask again soon; failed: names that gate this PR. */
export type ProjectCheckVerdict =
  | { kind: 'none' }
  | { kind: 'unreadable' }
  | { kind: 'failed'; blocking: Set<string> };

/** GitHub merge states in which a failed check of the project can be what holds the PR. */
const HELD_STATES = new Set(['BLOCKED', 'BEHIND', 'UNSTABLE']);

const isRed = (c: PrCheck): boolean => c.bucket === 'fail' || c.bucket === 'cancel';

/**
 * Judge a PR none of whose checks is one of this app's blocking checks.
 *
 * @param pr - Checkout and number of the PR / PR の作業ディレクトリと番号
 * @param checks - All checks reported for the PR / PR の全チェック
 * @param mergeState - GitHub's mergeStateStatus / GitHub のマージ状態
 * @param readRequired - Reader of the repository's required names / 必須の検査名の読み取り
 * @returns Whether the project's own CI failed / そのプロジェクトの CI が失敗したか
 */
export async function judgeProjectChecks(
  pr: { cwd: string; prNumber: number },
  checks: PrCheck[],
  mergeState: string | null,
  readRequired: typeof readRequiredCheckNames = readRequiredCheckNames,
): Promise<ProjectCheckVerdict> {
  const red = checks.filter(isRed);
  // Checked first: a waiting PR must not cost another gh call on every evaluation.
  if (red.length === 0 || !mergeState || !HELD_STATES.has(mergeState)) return { kind: 'none' };

  const required = await readRequired(pr.cwd, pr.prNumber);
  if (required === null) return { kind: 'unreadable' };
  // A repository without branch protection requires nothing: every check it runs counts.
  const blocking = new Set(required.length > 0 ? required : checks.map((c) => c.name));
  return red.some((c) => blocking.has(c.name)) ? { kind: 'failed', blocking } : { kind: 'none' };
}
