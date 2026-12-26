/**
 * rapi-browser-operation design doc test
 *
 * Checks that the command table and the stop section of the design document
 * both define `stopEpoch` as the value taken when the request starts.
 * It does not check the stop behaviour itself, which is not implemented yet.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DOC_PATH = path.resolve(__dirname, '../../docs/design/rapi-browser-operation.md');
const STOP_EPOCH_ROW = /^\|\s*`stopEpoch`\s*\|.*$/m;

const readDoc = () => fs.readFileSync(DOC_PATH, 'utf8');

/**
 * Lists how the document departs from the single definition of `stopEpoch`.
 *
 * @param {string} markdown - document text / 設計書の本文
 * @returns {string[]} problems, empty when consistent / 問題の一覧（一致していれば空）
 */
function findStopEpochProblems(markdown) {
  const lines = markdown.split(/\r?\n/);
  const problems = [];

  const rows = lines.filter((line) => STOP_EPOCH_ROW.test(line));
  if (rows.length !== 1) {
    problems.push(`expected one stopEpoch row, found ${rows.length}`);
  }
  for (const row of rows) {
    if (!row.includes('依頼の開始時')) problems.push('row: not defined at request start');
    if (!row.includes('同じ依頼の命令')) problems.push('row: value not shared by the request');
    if (row.includes('命令を出した時点')) problems.push('row: defined at command issue time');
  }

  const start = lines.indexOf('### 停止');
  if (start === -1) {
    problems.push('stop section is missing');
    return problems;
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('#'));
  const section = rest.slice(0, end === -1 ? rest.length : end).join('\n');
  for (const sentence of [
    '命令の `stopEpoch` は依頼の開始時の値です',
    '現在の値と違う命令は実行しません',
  ]) {
    if (!section.includes(sentence)) problems.push(`stop section: missing "${sentence}"`);
  }
  return problems;
}

/** Replaces part of the real document and fails if nothing matched, so a control is never a no-op. */
function mutateDoc(pattern, replacement) {
  const original = readDoc();
  const mutated = original.replace(pattern, () => replacement);
  assert.notEqual(mutated, original, 'the mutation did not match the document');
  return mutated;
}

test('stopEpoch is defined as the value at request start', () => {
  assert.deepEqual(findStopEpochProblems(readDoc()), []);
});

test('rejects the issue-time definition', () => {
  const doc = mutateDoc(STOP_EPOCH_ROW, '| `stopEpoch` | 命令を出した時点の停止の世代 |');
  assert.ok(findStopEpochProblems(doc).includes('row: defined at command issue time'));
});

test('reports a missing row and a missing section', () => {
  assert.deepEqual(findStopEpochProblems(''), [
    'expected one stopEpoch row, found 0',
    'stop section is missing',
  ]);
});

test('rejects a duplicated stopEpoch row', () => {
  const row = readDoc().match(STOP_EPOCH_ROW)[0].trimEnd();
  const doc = mutateDoc(STOP_EPOCH_ROW, `${row}\n${row}`);
  assert.ok(findStopEpochProblems(doc).includes('expected one stopEpoch row, found 2'));
});

test('rejects a changed stop section', () => {
  const doc = mutateDoc('依頼の開始時の値です', '命令を出した時点の値です');
  assert.equal(findStopEpochProblems(doc).filter((p) => p.startsWith('stop section')).length, 1);
});

test('accepts CRLF line endings', () => {
  const lf = readDoc().replace(/\r\n/g, '\n');
  const crlf = lf.replace(/\n/g, '\r\n');
  assert.deepEqual(findStopEpochProblems(crlf), findStopEpochProblems(lf));
  assert.deepEqual(findStopEpochProblems(crlf), []);
});
