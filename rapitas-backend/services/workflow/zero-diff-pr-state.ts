/**
 * zero-diff-pr-state
 *
 * Reads and judges the `gh pr view` answer for a zero-diff conflict resolution.
 * Not responsible for the worktree checks or for completing the task.
 */
const NON_CONFLICTING = new Set(['CLEAN', 'HAS_HOOKS', 'BLOCKED', 'BEHIND', 'UNSTABLE']);
export const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
export const PR_FIELDS = 'number,state,mergedAt,mergeable,mergeStateStatus,headRefOid';

// GitHub answers UNKNOWN while it recomputes mergeability after a push. Two confirmations per
// verify save wait at most 20s together, which stays under SERVER_IDLE_TIMEOUT_S (30s).
const UNKNOWN_PR_RETRIES = 2;
const UNKNOWN_PR_RETRY_MS = 5_000;

export type PrEvidence = {
  state: 'OPEN' | 'MERGED';
  mergedAt: string | null;
  mergeable: string;
  mergeStateStatus: string;
  headRefOid: string;
};

function parsePr(raw: string, prNumber: number) {
  const pr = JSON.parse(raw) as Record<string, unknown> | null;
  if (
    !pr ||
    pr.number !== prNumber ||
    typeof pr.headRefOid !== 'string' ||
    !OID.test(pr.headRefOid) ||
    typeof pr.mergeable !== 'string' ||
    typeof pr.mergeStateStatus !== 'string'
  )
    return null;
  const { state, mergedAt, mergeable, mergeStateStatus, headRefOid } = pr;
  return { state, mergedAt, mergeable, mergeStateStatus, headRefOid };
}

function confirmedEvidence(pr: ReturnType<typeof parsePr>): PrEvidence | null {
  if (!pr) return null;
  const { state, mergedAt, mergeable, mergeStateStatus, headRefOid } = pr;
  if (
    state === 'MERGED' &&
    typeof mergedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T/.test(mergedAt) &&
    Number.isFinite(Date.parse(mergedAt))
  )
    return { state, mergedAt, mergeable, mergeStateStatus, headRefOid };
  if (
    state === 'OPEN' &&
    mergedAt === null &&
    mergeable === 'MERGEABLE' &&
    NON_CONFLICTING.has(mergeStateStatus)
  )
    return { state, mergedAt, mergeable, mergeStateStatus, headRefOid };
  return null;
}

// A settled refusal (conflicting, closed, merged) does not change by waiting.
function isRecomputing(pr: ReturnType<typeof parsePr>): boolean {
  return (
    pr !== null &&
    pr.state === 'OPEN' &&
    pr.mergedAt === null &&
    pr.mergeable !== 'CONFLICTING' &&
    pr.mergeStateStatus !== 'DIRTY' &&
    (pr.mergeable === 'UNKNOWN' || pr.mergeStateStatus === 'UNKNOWN')
  );
}

/**
 * Read the PR until GitHub has finished recomputing it, within a fixed number of retries.
 *
 * @param read - One `gh pr view` call returning its JSON. / `gh pr view` を1回呼ぶ関数
 * @param prNumber - Expected PR number. / 対象の PR 番号
 * @param sleep - Wait between reads. / 読み直しの間の待ち
 * @returns The evidence of a mergeable or merged PR, else null. / 確認できた根拠、なければ null
 * @throws {Error} When the read fails or the answer is not JSON. / 取得や解析に失敗した場合
 */
export async function readConfirmedPr(
  read: () => Promise<string>,
  prNumber: number,
  sleep: (ms: number) => Promise<unknown>,
): Promise<PrEvidence | null> {
  let pr = parsePr(await read(), prNumber);
  for (let retry = 0; retry < UNKNOWN_PR_RETRIES && isRecomputing(pr); retry++) {
    await sleep(UNKNOWN_PR_RETRY_MS);
    pr = parsePr(await read(), prNumber);
  }
  return confirmedEvidence(pr);
}
