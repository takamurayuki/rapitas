/**
 * verify-claim-unreadable
 *
 * The fixed shape of the two rejections for a report whose claim cannot be read
 * (none at all, or a broken block). The validator writes them and the repair
 * classifier recognises them from the same constants. Not responsible for
 * parsing the claim (verify-claim.ts).
 */

// NOTE: one line and no leading ``` — the reason is appended to verify.md, where a
// line-start fence would read as a second claim block.
/** How to write the block, with a one-line example. / 申告の書き方と記入例 */
export const CLAIM_WRITING_GUIDE =
  '書き方: `# 検証レポート` の見出しの後に、言語名 json:verify-claim の囲みを1つ置き、自己検証 GET 応答の claimTemplate を貼って overall と criteria を埋めてください。例: {"version":1,"overall":"success","runId":"<runId>","sha":"<revision>","tests":{"ran":true,"failed":0,"passed":1},"criteria":[{"index":1,"status":"met","evidence":"<根拠>"}]}';

/** Rejection of a report with no claim block. / 申告なしの差し戻し理由 */
export const CLAIM_MISSING_REASON = `verify-claim claim-missing: json:verify-claim の申告がありません。 «申告なし» ${CLAIM_WRITING_GUIDE}`;

const MALFORMED_PREFIX = 'verify-claim claim-malformed: ';
const MALFORMED_TAIL = ` 申告が読めません。${CLAIM_WRITING_GUIDE}`;

/**
 * Add how to write the block to a `claim-malformed` rejection.
 *
 * @param message - The rejection message of verify-claim.ts / 照合側の差し戻し文
 * @returns The full reason / 差し戻し理由
 */
export function describeMalformedClaim(message: string): string {
  return `${message}${MALFORMED_TAIL}`;
}

/**
 * Whether a bounce reason says nothing but "the claim could not be read".
 * Full match only: a reason with further findings appended keeps the ordinary
 * judgement.
 *
 * @param reason - Stored bounce reason / 記録された差し戻し理由
 * @returns true for exactly one of the two fixed shapes / 2形のどちらかに完全一致なら true
 */
export function isClaimUnreadableOnlyReason(reason: string): boolean {
  if (reason === CLAIM_MISSING_REASON) return true;
  if (!reason.startsWith(MALFORMED_PREFIX) || !reason.endsWith(MALFORMED_TAIL)) return false;
  const detail = reason.slice(MALFORMED_PREFIX.length, -MALFORMED_TAIL.length);
  return /^[^\n«»]+ «[^«»]*»$/.test(detail);
}
