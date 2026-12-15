/**
 * verify-claim.unreadable-detail
 *
 * Locates a `json:verify-claim` block that is closed but is not valid JSON, so a save
 * can be refused with the lines and the text that spilled past the fence.
 * Not responsible for other malformed kinds (unclosed, multiple, wrong types).
 */

import { FENCE, parseVerifyClaim } from './verify-claim';

/** Maximum characters of the text after the closing fence. / はみ出し先頭の最大文字数 */
export const SPILL_MAX_CHARS = 200;

/** Where and why a claim block could not be read. / 読めなかった申告の位置と理由 */
export interface UnreadableClaimDetail {
  /** 1-based line of the opening fence. / 開きの行 */
  startLine: number;
  /** 1-based line of the closing fence. / 閉じの行 */
  endLine: number;
  /** Text right after the closing fence (up to 200 characters). / 閉じの直後の本文 */
  spill: string;
  /** The JSON.parse message, informational only. / JSON.parse の例外文面 */
  reason: string;
}

/**
 * Describe a claim block that is closed but not valid JSON.
 *
 * @param content - verify.md body. / verify.md 本文
 * @returns The detail, or null when the claim is readable, absent, or malformed in another way. / 詳細（該当しなければ null）
 */
export function describeUnreadableClaim(content: string): UnreadableClaimDetail | null {
  const parsed = parseVerifyClaim(content);
  // NOTE: only the JSON syntax error is refused; the other malformed kinds keep the
  // old path (saved, then sent back by the verify gate).
  if (parsed.kind !== 'malformed' || parsed.reason !== 'block is not valid JSON') return null;
  const match = [...content.matchAll(FENCE)][0];
  if (!match || match.index === undefined) return null;

  const before = content.slice(0, match.index);
  const startLine = before.split('\n').length;
  const endLine = startLine + (match[0].match(/\n/g)?.length ?? 0);
  // Array.from keeps surrogate pairs whole when cutting at 200 characters.
  const spill = Array.from(content.slice(match.index + match[0].length))
    .slice(0, SPILL_MAX_CHARS)
    .join('');
  let reason = 'block is not valid JSON';
  try {
    JSON.parse(match[1]);
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }
  return { startLine, endLine, spill, reason };
}
