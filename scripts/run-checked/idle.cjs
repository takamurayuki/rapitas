/**
 * run-checked/idle
 *
 * Pure decisions for run-checked's silent-command stop: whether the silence has
 * lasted too long, and how often to check. Takes the time as an argument so tests
 * can drive it with a fake clock. Does not own the timer or stop anything.
 */
'use strict';

/**
 * Decide whether a command has been silent for too long.
 *
 * NOTE: An interval exactly equal to the limit stops the command (`>=`); this is
 * the behaviour of the original `elapsed < limit` => keep-running check.
 *
 * @param {number} now - Current time in ms / 現在時刻
 * @param {number} lastOutputAt - Time of the last output in ms / 最後の出力の時刻
 * @param {number} limitMs - Idle limit in ms; 0 or less disables it / 上限（0以下は無効）
 * @returns {boolean} True when the command should be stopped / 止めるべきなら true
 */
function shouldStopForIdle(now, lastOutputAt, limitMs) {
  if (!(limitMs > 0)) return false;
  return now - lastOutputAt >= limitMs;
}

/**
 * Interval between idle checks: a quarter of the limit, kept within 50..1000 ms.
 *
 * @param {number} limitMs - Idle limit in ms / 無出力の上限
 * @returns {number} Check interval in ms / 確認の間隔
 */
function idleTickMs(limitMs) {
  return Math.min(1000, Math.max(50, Math.floor(limitMs / 4)));
}

module.exports = { shouldStopForIdle, idleTickMs };
