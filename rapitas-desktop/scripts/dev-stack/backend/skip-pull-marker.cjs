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
 * Consume the marker: delete it whatever it says, and report whether this
 * restart should skip the pull.
 *
 * @param {string} dataDir - dev.js's DESKTOP_DATA_DIR / データディレクトリ
 * @param {{ now?: number }} [options] - Clock override for tests / テスト用の時刻
 * @returns {{ skip: boolean, reason: 'none'|'requested'|'stale'|'unreadable', ageMs?: number }}
 *   Whether to skip, and why / 取り込みを省略するかとその理由
 */
function consumeSkipPullMarker(dataDir, options = {}) {
  const now = options.now ?? Date.now();
  const file = path.join(dataDir, SKIP_PULL_MARKER_FILE);
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return { skip: false, reason: 'none' };
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // NOTE: A marker that cannot be deleted still expires after MAX_MARKER_AGE_MS.
  }
  const at = Number.parseInt(content.trim(), 10);
  if (!Number.isFinite(at)) return { skip: false, reason: 'unreadable' };
  const ageMs = now - at;
  if (ageMs > MAX_MARKER_AGE_MS || ageMs < -MAX_FUTURE_SKEW_MS) {
    return { skip: false, reason: 'stale' };
  }
  return { skip: true, reason: 'requested', ageMs };
}

module.exports = { consumeSkipPullMarker, SKIP_PULL_MARKER_FILE, MAX_MARKER_AGE_MS };
