/**
 * changed-tests-gate tests (#1410)
 *
 * A changed test runs without registration, an excluded integration test is
 * reported rather than silently dropped, and the backend run is green only
 * when bun's own report shows every changed file ran.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { selectChangedTests, filesInJunit, judgeBun } = require('./changed-tests-gate.cjs');

const changed = [
  'rapitas-backend/services/x.ts',
  'rapitas-backend/services/x.test.ts',
  'rapitas-backend/tests/integration/live.test.ts',
  'rapitas-frontend/src/a/B.test.tsx',
  'rapitas-frontend/src/a/b.ts',
  'rapitas-frontend/e2e/flow.test.ts',
  'scripts/foo.test.cjs',
];

test('selects each package’s changed tests; integration tests are listed as excluded', () => {
  assert.deepEqual(selectChangedTests(changed, 'backend'), {
    run: ['services/x.test.ts'],
    excluded: ['tests/integration/live.test.ts'],
  });
  assert.deepEqual(selectChangedTests(changed, 'frontend'), {
    run: ['src/a/B.test.tsx'],
    excluded: [],
  });
});

const junit = (files) =>
  `<testsuites>${files.map((f) => `<testsuite name="${f}" file="${f}" tests="1">`).join('')}</testsuites>`;

test('junit file attributes are read with Windows separators normalised', () => {
  assert.deepEqual([...filesInJunit(junit(['services\\x.test.ts', 'tests/y.test.ts']))].sort(), [
    'services/x.test.ts',
    'tests/y.test.ts',
  ]);
});

test('green only when every changed file ran and bun exited 0', () => {
  const wanted = ['services/x.test.ts'];
  assert.deepEqual(judgeBun({ wanted, exitCode: 0, junit: junit(wanted) }), []);
  // The acceptance case: a deliberately broken new test fails the check.
  assert.match(judgeBun({ wanted, exitCode: 1, junit: junit(wanted) }).join(), /exited 1/);
  assert.match(judgeBun({ wanted, exitCode: 0, junit: junit([]) }).join(), /not run by bun/);
  assert.match(judgeBun({ wanted, exitCode: 0, junit: null }).join(), /no junit report/);
  assert.match(judgeBun({ wanted, exitCode: null, junit: null }).join(), /did not run/);
});

// One bun process for ~1000 changed files (a release PR to main) stalled about
// 210 files in, twice, until the job timed out; one process per batch keeps
// each run short. Every batch is still judged, so one bad batch fails the gate.
const { batchesOf, judgeBatches } = require('./changed-tests-gate.cjs');

test('splits the files into batches of at most the given size, in order, none lost', () => {
  const files = Array.from({ length: 7 }, (_, i) => `t${i}.test.ts`);
  assert.deepEqual(batchesOf(files, 3), [
    ['t0.test.ts', 't1.test.ts', 't2.test.ts'],
    ['t3.test.ts', 't4.test.ts', 't5.test.ts'],
    ['t6.test.ts'],
  ]);
  assert.deepEqual(batchesOf([], 3), []);
  assert.throws(() => batchesOf(files, 0), /size/);
});

test('the batched run is green only when every batch is green', () => {
  const a = ['a.test.ts'];
  const b = ['b.test.ts'];
  const ok = (w) => ({ wanted: w, exitCode: 0, junit: junit(w) });
  assert.deepEqual(judgeBatches([ok(a), ok(b)]), []);
  const failed = { wanted: b, exitCode: 1, junit: junit(b) };
  assert.match(judgeBatches([ok(a), failed]).join(), /exited 1/);
  const notRun = { wanted: b, exitCode: 0, junit: junit([]) };
  assert.match(judgeBatches([ok(a), notRun]).join(), /not run by bun: b\.test\.ts/);
  const noSpawn = { wanted: b, exitCode: null, junit: null };
  assert.match(judgeBatches([ok(a), noSpawn]).join(), /did not run/);
  // Judging nothing must not read as a pass.
  assert.match(judgeBatches([]).join(), /no batch/);
});
