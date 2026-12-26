'use strict';
/**
 * skip-pull-marker.test
 *
 * The one-shot marker the backend leaves for a restart-only request. What
 * matters: it is honoured once, it is deleted when read, and a stale or
 * garbled one is deleted without skipping a pull. A marker that is there but
 * cannot be read still skips the pull, and one that cannot be deleted is not
 * honoured a second time by the same dev.js.
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  consumeSkipPullMarker,
  createSkipPullMarkerConsumer,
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

// Read errors other than "no such file" (EACCES, EBUSY, ...) after the backend
// wrote the marker: the user asked for no update, so the pull is skipped.
test('a marker that exists but cannot be read skips the pull with a warning', () => {
  fs.mkdirSync(markerAt()); // readFileSync throws EISDIR, not ENOENT
  const warnings = [];
  const result = consumeSkipPullMarker(dir, { now: NOW, warn: (m) => warnings.push(m) });
  assert.equal(result.skip, true);
  assert.equal(result.reason, 'read-failed');
  assert.ok(warnings.some((m) => m.includes('EISDIR')));
});

/** An fs error with the given code, as Node raises them. */
const fsError = (code) => Object.assign(new Error(`${code}: simulated`), { code });

/** Make the real fs.rmSync fail for the marker only, counting the attempts. */
function failMarkerDelete(t, code) {
  const attempts = { count: 0 };
  const original = fs.rmSync;
  t.mock.method(fs, 'rmSync', (target, ...rest) => {
    if (target !== markerAt()) return original(target, ...rest);
    attempts.count += 1;
    throw fsError(code);
  });
  return attempts;
}

// A marker that stays behind because it cannot be deleted must not make a
// later, ordinary restart of the same dev.js skip its pull too.
test('a marker that cannot be deleted warns and is not consumed a second time', (t) => {
  write(String(NOW - 5_000));
  const attempts = failMarkerDelete(t, 'EBUSY');
  const warnings = [];
  const warn = (m) => warnings.push(m);
  assert.equal(consumeSkipPullMarker(dir, { now: NOW, warn }).skip, true);
  assert.ok(fs.existsSync(markerAt()));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EBUSY/);
  assert.deepEqual(consumeSkipPullMarker(dir, { now: NOW + 30_000, warn }), {
    skip: false,
    reason: 'already-consumed',
  });
  // Still tries to get rid of it on every later read.
  assert.equal(attempts.count, 2);
});

for (const code of ['EACCES', 'EBUSY']) {
  test(`a ${code} read skips the pull, warns and tries to delete the marker`, (t) => {
    write(String(NOW - 5_000));
    const original = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      if (target === markerAt()) throw fsError(code);
      return original(target, ...rest);
    });
    const warnings = [];
    const result = consumeSkipPullMarker(dir, { now: NOW, warn: (m) => warnings.push(m) });
    assert.deepEqual(result, { skip: true, reason: 'read-failed', code });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(code));
    assert.equal(fs.existsSync(markerAt()), false);
  });
}

test('no marker reads as none without a warning', () => {
  const warnings = [];
  const result = consumeSkipPullMarker(dir, { now: NOW, warn: (m) => warnings.push(m) });
  assert.deepEqual(result, { skip: false, reason: 'none' });
  assert.deepEqual(warnings, []);
});

// A new restart-only request rewrites the marker with a new time; the record
// is of the marker consumed, not of the file name.
test('a new marker written after an undeletable one is honoured', (t) => {
  write(String(NOW - 5_000));
  failMarkerDelete(t, 'EBUSY');
  const quiet = () => {};
  assert.equal(consumeSkipPullMarker(dir, { now: NOW, warn: quiet }).skip, true);
  write(String(NOW + 50_000));
  assert.equal(consumeSkipPullMarker(dir, { now: NOW + 60_000, warn: quiet }).skip, true);
});

test('each consumer keeps its own record', (t) => {
  write(String(NOW - 5_000));
  failMarkerDelete(t, 'EBUSY');
  const quiet = () => {};
  assert.equal(createSkipPullMarkerConsumer()(dir, { now: NOW, warn: quiet }).skip, true);
  assert.equal(createSkipPullMarkerConsumer()(dir, { now: NOW, warn: quiet }).skip, true);
});
