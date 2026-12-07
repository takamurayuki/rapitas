/**
 * process-kill/table/reader-stats
 *
 * Per-process counters of process-table reads and the PowerShell launches they
 * cost. Not responsible for logging them (process-snapshot/reader-stats-log.ts).
 */
'use strict';

const KEYS = [
  'spawns', // reader processes started
  'staleDropped', // late answers thrown away
  'legacyCalls', // async one-shot fallbacks
  'timeouts', // requests the reader did not answer in time (sent or queued)
  'timeoutKills', // readers killed for timing out
  'oneShotTimeouts', // one-shot powershell.exe runs (async or sync) that hit their ceiling
  'coalesced', // full-table reads that joined another one
  'syncFull', // synchronous one-shots of the whole table
  'syncPid', // synchronous one-shots of named PIDs
];

const zero = () => Object.fromEntries(KEYS.map((k) => [k, 0]));
let stats = zero();

/** @param {string} key - Counter to add one to / 加算する計数 */
function bump(key) {
  stats[key] += 1;
}

/**
 * Count a failed one-shot when it failed by timing out: execFile reports that as
 * `killed`, spawnSync as ETIMEDOUT.
 *
 * @param {{killed?: boolean, code?: unknown} | null | undefined} err - The failure / 失敗
 */
function noteOneShotFailure(err) {
  if (err && (err.killed || err.code === 'ETIMEDOUT')) bump('oneShotTimeouts');
}

/** @returns {Record<string, number>} A copy of the counters / 計数の写し */
function getReaderStats() {
  return { ...stats };
}

/** Set every counter back to zero (tests). */
function resetReaderStats() {
  stats = zero();
}

module.exports = { bump, noteOneShotFailure, getReaderStats, resetReaderStats };
