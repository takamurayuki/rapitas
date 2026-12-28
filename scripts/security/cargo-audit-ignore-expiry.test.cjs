/**
 * cargo-audit-ignore-expiry tests
 *
 * cargo-audit's `ignore` list has no expiry of its own, so a time-boxed
 * exception would silently become permanent. This guard turns CI red the day
 * an ignore marked `# expires: YYYY-MM-DD` passes its date, and refuses an
 * ignore whose marker is malformed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseIgnores, findProblems } = require('./cargo-audit-ignore-expiry.cjs');

const AUDIT_TOML = path.join(
  __dirname,
  '..',
  '..',
  'rapitas-desktop',
  'src-tauri',
  '.cargo',
  'audit.toml',
);

const SAMPLE = `[advisories]
ignore = [
  # old, no marker
  "RUSTSEC-2026-0194",
  # expires: 2027-01-31
  "RUSTSEC-2026-0724",
]
`;

test('reads each ignore with the expiry written just above it', () => {
  assert.deepEqual(parseIgnores(SAMPLE), [
    { id: 'RUSTSEC-2026-0194', expires: null },
    { id: 'RUSTSEC-2026-0724', expires: '2027-01-31' },
  ]);
});

test('an ignore is live through its expiry day', () => {
  assert.deepEqual(findProblems(SAMPLE, new Date('2027-01-31T23:00:00Z')), []);
});

test('an ignore past its expiry is a problem', () => {
  const problems = findProblems(SAMPLE, new Date('2027-02-01T00:00:00Z'));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /RUSTSEC-2026-0724/);
});

test('a malformed expiry marker is a problem, not a missing one', () => {
  const bad = SAMPLE.replace('2027-01-31', '2027/01/31');
  const problems = findProblems(bad, new Date('2026-12-28T00:00:00Z'));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /RUSTSEC-2026-0724/);
});

test('the zbus ignore carries an expiry (task 2344 removes it)', () => {
  const entry = parseIgnores(fs.readFileSync(AUDIT_TOML, 'utf8')).find(
    (e) => e.id === 'RUSTSEC-2026-0724',
  );
  if (entry) assert.ok(entry.expires, 'RUSTSEC-2026-0724 must keep its # expires: marker');
});

test('no ignore in the shipped audit.toml has expired', () => {
  assert.deepEqual(findProblems(fs.readFileSync(AUDIT_TOML, 'utf8'), new Date()), []);
});
