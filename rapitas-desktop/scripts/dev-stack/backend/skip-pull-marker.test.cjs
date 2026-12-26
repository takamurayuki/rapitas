'use strict';
/**
 * skip-pull-marker.test
 *
 * The one-shot marker the backend leaves for a restart-only request. What
 * matters: it is honoured once, it is deleted when read, and a stale or
 * garbled one is deleted without skipping a pull.
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  consumeSkipPullMarker,
  SKIP_PULL_MARKER_FILE,
  MAX_MARKER_AGE_MS,
} = require('./skip-pull-marker.cjs');

const NOW = 1_700_000_000_000;
let dir;
const markerAt = () => path.join(dir, SKIP_PULL_MARKER_FILE);
const write = (content) => fs.writeFileSync(markerAt(), content);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-pull-marker-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// The backend writes the same name (rapitas-backend/.../skip-pull-marker.ts).
test('reads the file name the backend writes', () => {
  assert.equal(SKIP_PULL_MARKER_FILE, '.restart-skip-pull-once');
});

test('no marker: the pull runs', () => {
  assert.deepEqual(consumeSkipPullMarker(dir, { now: NOW }), { skip: false, reason: 'none' });
});

test('a fresh marker skips the pull once and is deleted', () => {
  write(String(NOW - 5_000));
  assert.deepEqual(consumeSkipPullMarker(dir, { now: NOW }), {
    skip: true,
    reason: 'requested',
    ageMs: 5_000,
  });
  assert.equal(fs.existsSync(markerAt()), false);
  assert.deepEqual(consumeSkipPullMarker(dir, { now: NOW }), { skip: false, reason: 'none' });
});

// A marker the backend left without the exit that should have followed must
// not stop a legitimate pull much later.
test('a stale marker is deleted and the pull runs', () => {
  write(String(NOW - MAX_MARKER_AGE_MS - 1));
  assert.equal(consumeSkipPullMarker(dir, { now: NOW }).skip, false);
  assert.equal(consumeSkipPullMarker(dir, { now: NOW }).reason, 'none');
  assert.equal(fs.existsSync(markerAt()), false);
});

test('a marker from the future is treated as stale', () => {
  write(String(NOW + 10 * 60_000));
  assert.deepEqual(consumeSkipPullMarker(dir, { now: NOW }), { skip: false, reason: 'stale' });
});

test('a garbled marker is deleted and the pull runs', () => {
  write('not a time');
  assert.deepEqual(consumeSkipPullMarker(dir, { now: NOW }), {
    skip: false,
    reason: 'unreadable',
  });
  assert.equal(fs.existsSync(markerAt()), false);
});

test('a data directory that does not exist reads as no marker', () => {
  assert.deepEqual(consumeSkipPullMarker(path.join(dir, 'missing'), { now: NOW }), {
    skip: false,
    reason: 'none',
  });
});
