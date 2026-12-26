'use strict';
/**
 * backend/skip-pull-marker
 *
 * Reads and deletes the one-shot marker the backend leaves when the phone's
 * 「再起動だけ（更新しない）」 asks for a restart without a pull
 * (rapitas-backend/services/scheduling/auto-restart-merged-code/skip-pull-marker.ts).
 * Every other exit-75 restart leaves no marker and pulls as before (#1563).
 * Not responsible for the pull itself — restart.cjs decides what to run.
 */
const fs = require('fs');
const path = require('path');

/** File name inside the data directory dev.js hands the backend (RAPITAS_DATA_DIR). */
const SKIP_PULL_MARKER_FILE = '.restart-skip-pull-once';

/**
 * How old a marker may be and still count. The backend writes it at most
 * ~30s (its shutdown watchdog) before exiting, so anything older was left by
 * a restart that never happened and must not hold back a later pull.
 */
const MAX_MARKER_AGE_MS = 2 * 60_000;

/** Slack for a clock that steps backwards between the write and the read. */
const MAX_FUTURE_SKEW_MS = 60_000;

/**
 * Delete the marker, warning when it stays behind.
 *
 * @param {string} file - Marker path / 印のパス
 * @param {(message: string) => void} warn - Warning sink / 警告の出力先
 */
function removeMarker(file, warn) {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    warn(
      `  Could not delete the restart-only marker ${file} (${err?.code ?? err}); ` +
        'this dev.js will not honour it again, but delete it by hand.',
    );
  }
}

/**
 * Build a consumer with its own record of the markers it has consumed.
 *
 * NOTE: The record is what stops a marker that could not be deleted from
 * skipping a second, ordinary restart of the same dev.js within the age
 * limit. It is keyed on the path and the content (the request time), so a
 * new restart-only request, which rewrites the time, is honoured again.
 *
 * @returns {(dataDir: string, options?: { now?: number, warn?: (message: string) => void }) =>
 *   { skip: boolean, reason: 'none'|'requested'|'stale'|'unreadable'|'read-failed'|'already-consumed', ageMs?: number, code?: string }}
 *   The consume function / 印を読んで消す関数
 */
function createSkipPullMarkerConsumer() {
  const consumed = new Set();

  /**
   * Consume the marker: delete it whatever it says, and report whether this
   * restart should skip the pull.
   *
   * @param {string} dataDir - dev.js's DESKTOP_DATA_DIR / データディレクトリ
   * @param {{ now?: number, warn?: (message: string) => void }} [options] - Clock and warning sink overrides for tests / テスト用の時刻と警告の出力先
   * @returns Whether to skip, and why / 取り込みを省略するかとその理由
   */
  return function consume(dataDir, options = {}) {
    const now = options.now ?? Date.now();
    const warn = options.warn ?? console.warn;
    const file = path.join(dataDir, SKIP_PULL_MARKER_FILE);
    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return { skip: false, reason: 'none' };
      // NOTE: The file is there (or may be) but cannot be read (EACCES, EBUSY
      // while the backend still holds it, ...). Skip: the user asked for no
      // update, and pulling here would ignore that without a word.
      const code = err?.code ?? String(err);
      warn(
        `  Could not read the restart-only marker ${file} (${code}); ` +
          'skipping the pull to honour the restart-only request.',
      );
      removeMarker(file, warn);
      return { skip: true, reason: 'read-failed', code };
    }
    const key = `${file}\0${content}`;
    if (consumed.has(key)) {
      // Left behind by a failed delete; it was honoured once already.
      removeMarker(file, warn);
      return { skip: false, reason: 'already-consumed' };
    }
    consumed.add(key);
    removeMarker(file, warn);
    const at = Number.parseInt(content.trim(), 10);
    if (!Number.isFinite(at)) return { skip: false, reason: 'unreadable' };
    const ageMs = now - at;
    if (ageMs > MAX_MARKER_AGE_MS || ageMs < -MAX_FUTURE_SKEW_MS) {
      return { skip: false, reason: 'stale' };
    }
    return { skip: true, reason: 'requested', ageMs };
  };
}

/** The consumer for this dev.js process; its record lives as long as dev.js. */
const consumeSkipPullMarker = createSkipPullMarkerConsumer();

module.exports = {
  consumeSkipPullMarker,
  createSkipPullMarkerConsumer,
  SKIP_PULL_MARKER_FILE,
  MAX_MARKER_AGE_MS,
};
