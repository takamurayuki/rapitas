'use strict';
/**
 * sanitize-log
 *
 * Makes externally sourced values safe to print: control characters are replaced
 * so a value cannot forge log lines or drive the terminal.
 * It does not truncate; length is not a log-injection concern.
 */

/**
 * Replaces C0 controls, DEL and C1 controls with `?` (replaced, not removed, so
 * the position of the odd character stays visible).
 *
 * @param {unknown} value - Value to print / ログに出す値
 * @returns {string} Single-line safe string / 制御文字を含まない文字列
 */
function sanitizeForLog(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
}

module.exports = { sanitizeForLog };
