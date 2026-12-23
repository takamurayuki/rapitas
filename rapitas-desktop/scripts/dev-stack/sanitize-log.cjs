'use strict';
/**
 * sanitize-log
 *
 * Makes externally sourced values safe to print: CR and LF are removed and other
 * control characters are replaced, so a value cannot forge log lines or drive
 * the terminal. It does not truncate; length is not a log-injection concern.
 */

/**
 * Removes CR and LF, then replaces the other C0 controls, DEL and C1 controls
 * with `?` (replaced, not removed, so the position of the odd character stays
 * visible).
 *
 * @param {unknown} value - Value to print / ログに出す値
 * @returns {string} Single-line safe string / 制御文字を含まない文字列
 */
function sanitizeForLog(value) {
  // NOTE: CR and LF are removed explicitly so static analysis (CodeQL
  // js/log-injection) can recognize the sanitizer; a character range is not enough.
  return String(value)
    .replace(/\n|\r/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

module.exports = { sanitizeForLog };
