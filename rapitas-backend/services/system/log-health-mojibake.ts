/**
 * log-health-mojibake
 *
 * Restores a logged message whose UTF-8 bytes were read back one byte per
 * character (atob() of a UTF-8 Base64, a Latin-1 decode), so a concern filed
 * from it carries readable text. It does not guess at any other encoding.
 */

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Re-decode a byte-per-char string as UTF-8 when that is what it is.
 *
 * Only strings made entirely of chars U+0000–U+00FF with at least one above
 * U+007F are candidates; they are returned decoded only when the bytes form
 * valid UTF-8. Genuine Latin-1 text (e.g. "café") is not valid UTF-8 and is
 * returned unchanged.
 *
 * @param text - Logged message / ログのメッセージ
 * @returns Readable message / 読めるメッセージ
 */
export function repairByteWiseUtf8(text: string): string {
  let highByte = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0xff) return text;
    if (code > 0x7f) highByte = true;
  }
  if (!highByte) return text;
  const bytes = Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return text;
  }
}
