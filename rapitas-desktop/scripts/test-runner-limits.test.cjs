'use strict';
/**
 * test-runner-limits.test
 *
 * Pins the time limits on the CI step that runs these scripts' tests. On
 * 2026-12-08 every printed test passed, yet `node --test` never exited and the
 * required Rust check stayed running for 40 minutes (task 1882).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WORKFLOW = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'test-lint.yml');
const STEP = 'Test the desktop dev-server scripts';

/** The non-comment lines of the named step; throws when the step is missing. */
function stepLines(yaml, name) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `CI step not found: ${name}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim().startsWith('- name:'));
  return rest
    .slice(0, end === -1 ? rest.length : end)
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('#'));
}

const hasTestTimeout = (lines) => lines.some((line) => /--test-timeout=60000(\s|$)/.test(line));
const hasStepTimeout = (lines) => lines.includes('timeout-minutes: 5');
const hasOuterTimeout = (lines) =>
  lines.some((line) => /run-checked\.cjs --timeout-ms 180000 .*-- node --test /.test(line));
const workflow = () => fs.readFileSync(WORKFLOW, 'utf8');

test('desktop の起動スクリプトのテスト手順に --test-timeout がある', () => {
  assert.throws(() => stepLines('', STEP), /CI step not found/);
  const crlf = `- name: ${STEP}\r\n  run: node --test --test-timeout=60000 x\r\n- name: next\r\n`;
  assert.equal(hasTestTimeout(stepLines(crlf, STEP)), true);

  assert.equal(hasTestTimeout(stepLines(workflow(), STEP)), true);
});

test('desktop の起動スクリプトのテスト手順に timeout-minutes がある', () => {
  const commentOnly = `- name: ${STEP}\n  # timeout-minutes: 5\n  run: x\n- name: next\n  timeout-minutes: 5\n`;
  assert.equal(hasStepTimeout(stepLines(commentOnly, STEP)), false);

  assert.equal(hasStepTimeout(stepLines(workflow(), STEP)), true);
});

// --test-timeout alone ends neither a hung test nor a leftover handle: its file
// process stays alive, so the step needs a limit that kills the process tree.
test('desktop の起動スクリプトのテスト手順に外側の上限がある', () => {
  assert.equal(hasOuterTimeout(stepLines(workflow(), STEP)), true);
});
