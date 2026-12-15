/**
 * gates-matrix.test
 *
 * node:test coverage for the workflow YAML reader and the job-name / matrix
 * expansion behind the quality-gates check. The gate rules themselves are
 * covered by quality-gates.test.cjs.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseYaml } = require('./workflow-yaml.cjs');
const { expandMatrix, reportedNames } = require('./gates-model.cjs');

test('parseYaml reads mappings, sequences, flow lists, block scalars and comments', () => {
  const doc = parseYaml(`
a: 1 # trailing comment
list:
  - "x"
  - 'y # not a comment'
flow: [one, 'two', "three"]
run: |
  echo hi
  echo there
next: value
`);
  assert.deepEqual(doc, {
    a: '1',
    list: ['x', 'y # not a comment'],
    flow: ['one', 'two', 'three'],
    run: 'echo hi\necho there',
    next: 'value',
  });
});

test('parseYaml rejects anchors instead of misreading them', () => {
  assert.throws(() => parseYaml('a: &anchor\n  b: 1\n'), /anchors/);
});

test('matrix: a name without a matrix expression gets the values appended', () => {
  const job = {
    name: 'CodeQL Analysis',
    strategy: { matrix: { language: ['javascript', 'typescript'] } },
  };
  assert.deepEqual(reportedNames('codeql', job), [
    'CodeQL Analysis (javascript)',
    'CodeQL Analysis (typescript)',
  ]);
});

test('matrix: exclude removes and a non-matching include adds a combination', () => {
  const combos = expandMatrix({
    os: ['linux', 'win'],
    node: ['20', '22'],
    exclude: [{ os: 'win', node: '20' }],
    include: [
      { os: 'linux', experimental: 'yes' },
      { os: 'mac', node: '22' },
    ],
  });
  assert.deepEqual(combos, [
    { os: 'linux', node: '20', experimental: 'yes' },
    { os: 'linux', node: '22', experimental: 'yes' },
    { os: 'win', node: '22' },
    { os: 'mac', node: '22' },
  ]);
});

test('matrix: an include chosen by expression reports the union of its literal lists', () => {
  // tauri-build.yml builds macOS on push only (2026-12-02); every name either
  // list can report must stay visible to the gates check.
  const include =
    "${{ fromJSON(github.event_name == 'pull_request' && " +
    `'[{"platform":"ubuntu-latest"},{"platform":"windows-latest"}]' || ` +
    `'[{"platform":"ubuntu-latest"},{"platform":"macos-latest"},{"platform":"windows-latest"}]') }}`;
  assert.deepEqual(reportedNames('build', { name: 'Build (${{ matrix.platform }})', strategy: { matrix: { include } } }), [
    'Build (ubuntu-latest)',
    'Build (windows-latest)',
    'Build (macos-latest)',
  ]);
});

test('matrix: an expression without literal lists still cannot be expanded', () => {
  assert.equal(expandMatrix({ include: '${{ fromJSON(needs.plan.outputs.matrix) }}' }), null);
});

test('a job without a name reports its key', () => {
  assert.deepEqual(reportedNames('build-it', { 'runs-on': 'x' }), ['build-it']);
});
