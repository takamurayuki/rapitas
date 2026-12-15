/**
 * process-kill/table/coalesce
 *
 * Merges identical reads that arrive before the shared one has started. Nothing
 * is cached, so every caller gets a read that began after its own request: a
 * check before a kill never sees an older table. Not responsible for reading.
 */
'use strict';

const { bump } = require('./reader-stats.cjs');

/** Reads waiting for their window to close, by key. */
const open = new Map();

/**
 * Join the read waiting under `key`, or open a window that starts one.
 *
 * @param {string} key - Identical requests share it / 同一要求のキー
 * @param {number} windowMs - How long to collect callers / 合流を待つ時間
 * @param {() => Promise<T>} read - Starts the shared read / 共有する読み取り
 * @returns {Promise<T>} The shared result or failure / 共有の結果
 * @template T
 */
function coalesce(key, windowMs, read) {
  const waiting = open.get(key);
  if (waiting) {
    bump('coalesced');
    return waiting.promise;
  }
  const entry = {};
  entry.promise = new Promise((resolve, reject) => {
    entry.start = () => {
      // Removed before reading: a later request must not join a read already sent.
      open.delete(key);
      clearTimeout(entry.timer);
      read().then(resolve, reject);
    };
    entry.timer = setTimeout(entry.start, windowMs);
  });
  open.set(key, entry);
  return entry.promise;
}

/** Start every waiting read now, so that no caller is left unanswered (reset). */
function flushCoalesced() {
  for (const entry of [...open.values()]) entry.start();
}

module.exports = { coalesce, flushCoalesced };
