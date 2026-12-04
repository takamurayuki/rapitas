/**
 * Decision inbox: PR decision rule
 *
 * The one rule, shared by the inbox and the pre-merge guard, for whether an
 * open PR still waits on a person: it changes a protected path and has no
 * valid human approval on its current head. Pure; fetching is elsewhere.
 */
import { PROTECTED_PATH_PATTERNS, type PrDecisionState } from './decision-inbox-types';

/**
 * Keep the files that are protected paths.
 *
 * @param files - Repo-relative paths / リポジトリ相対パス
 * @returns The protected subset, in input order / 保護パスの部分集合
 */
export function matchProtectedPaths(files: string[]): string[] {
  return files.filter((f) => {
    const normalized = f.replace(/\\/g, '/');
    return PROTECTED_PATH_PATTERNS.some((re) => re.test(normalized));
  });
}

/** Bot accounts approve mechanically, so their approval is not a person's decision. */
function isBotLogin(login: string): boolean {
  return login === '' || /\[bot\]$/i.test(login) || login.toLowerCase() === 'github-actions';
}

/** Each person's latest decisive review, by login; bots never count. */
function latestDecisiveReviews(
  state: PrDecisionState,
): Map<string, { state: string; commitSha: string | null }> {
  const latest = new Map<string, { state: string; commitSha: string | null }>();
  for (const r of state.reviews) {
    if (isBotLogin(r.author)) continue;
    // COMMENTED / PENDING neither grant nor withdraw an approval.
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) continue;
    latest.set(r.author, { state: r.state, commitSha: r.commitSha });
  }
  return latest;
}

/**
 * Whether a person approved the PR's current head and has not taken it back.
 * Each reviewer's latest decisive review counts: a later CHANGES_REQUESTED or
 * DISMISSED cancels their approval, and an approval of an older head does not
 * cover commits pushed since.
 *
 * @param state - The PR's current state / PRの現在の状態
 * @returns True when at least one human approval stands on the head / 現headに人の承認があればtrue
 */
export function isHumanApprovedAtHead(state: PrDecisionState): boolean {
  if (!state.headSha) return false;
  for (const r of latestDecisiveReviews(state).values()) {
    if (r.state === 'APPROVED' && r.commitSha === state.headSha) return true;
  }
  return false;
}

/**
 * Whether a person's CHANGES_REQUESTED still stands, on any commit: a push does
 * not lift it, only that reviewer or a dismissal does (task 1742).
 *
 * @param state - The PR's current state / PRの現在の状態
 * @returns True while GitHub still holds a human rejection / 人の差し戻しが残っていればtrue
 */
export function hasStandingChangesRequest(state: PrDecisionState): boolean {
  return [...latestDecisiveReviews(state).values()].some((r) => r.state === 'CHANGES_REQUESTED');
}

/**
 * The protected files an open PR changes while no person has approved its head.
 *
 * @param state - The PR's current state / PRの現在の状態
 * @returns Protected files awaiting a decision; [] when none is needed / 判断待ちの保護パス
 */
export function protectedFilesAwaitingDecision(state: PrDecisionState): string[] {
  if (state.state !== 'OPEN') return []; // merged or closed: the decision was made
  const hit = matchProtectedPaths(state.files);
  if (hit.length === 0) return [];
  return isHumanApprovedAtHead(state) ? [] : hit;
}
