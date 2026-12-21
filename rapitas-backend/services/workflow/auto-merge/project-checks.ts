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
 *
 * It also tells a green PR that only fell behind its base from one still waiting for CI, and names
 * the checks that gate one PR for the readers that show or record its CI state.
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

/**
 * Whether all that holds a PR of another repository is its out-of-date branch. With the rule
 * "branches must be up to date" GitHub never reports such a PR as CLEAN, so it waited for CI
 * until the timeout as soon as a sibling merged first (tsunagu PRs #83 and #84, 2026-12-21).
 * Says nothing about merging: the update starts a new CI run, which is judged from the start.
 *
 * @param pr - Checkout and number of the PR / PR の作業ディレクトリと番号
 * @param checks - All checks reported for the PR / PR の全チェック
 * @param mergeState - GitHub's mergeStateStatus / GitHub のマージ状態
 * @param readRequired - Reader of the repository's required names / 必須の検査名の読み取り
 * @returns True when every required check passed on a BEHIND branch; null when unreadable /
 *   必須の検査がすべて通った古い枝なら true。読めなければ null
 */
export async function isGreenButBehind(
  pr: { cwd: string; prNumber: number },
  checks: PrCheck[],
  mergeState: string | null,
  readRequired: typeof readRequiredCheckNames = readRequiredCheckNames,
): Promise<boolean | null> {
  if (mergeState !== 'BEHIND' || checks.length === 0) return false;
  const required = await readRequired(pr.cwd, pr.prNumber);
  if (required === null) return null;
  if (required.length === 0) return false;
  return required.every((name) => {
    const own = checks.filter((c) => c.name === name);
    return own.length > 0 && own.every((c) => c.bucket === 'pass' || c.bucket === 'skipping');
  });
}

/**
 * The check names that gate one PR. A PR that runs any of this app's gates is judged by them,
 * as before; a PR of another repository by its own required checks, or by every check it runs when
 * it requires none. Without this, every reader judging by this app's names answered `unknown` for
 * another project's PR whatever its CI did (tsunagu PR #84 showed unknown with both checks green).
 *
 * @param pr - Checkout and number of the PR / PR の作業ディレクトリと番号
 * @param checks - All checks reported for the PR / PR の全チェック
 * @param blocking - This app's gate names, null when unreadable / このアプリのゲート名
 * @param readRequired - Reader of the repository's required names / 必須の検査名の読み取り
 * @returns The names to judge by, or null when they cannot be read / 判定に使う名前。読めなければ null
 */
export async function resolveGatingNames(
  pr: { cwd: string; prNumber: number },
  checks: PrCheck[],
  blocking: Set<string> | null,
  readRequired: typeof readRequiredCheckNames = readRequiredCheckNames,
): Promise<Set<string> | null> {
  if (!blocking) return null;
  if (checks.length === 0 || checks.some((c) => blocking.has(c.name))) return blocking;
  const required = await readRequired(pr.cwd, pr.prNumber);
  if (required === null) return null;
  return new Set(required.length > 0 ? required : checks.map((c) => c.name));
}
