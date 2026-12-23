'use strict';
/**
 * sanitize-log.test
 *
 * Unit tests for sanitizeForLog: control characters are replaced, plain text is kept.
 */
const test = require('node:test');
const assert = require('node:assert');
const { sanitizeForLog } = require('./sanitize-log.cjs');

test('sanitizeForLog removes CR LF and replaces ESC', () => {
  assert.strictEqual(sanitizeForLog('a\r\nb\x1b[31mc'), 'ab?[31mc');
});

test('sanitizeForLog removes CR and LF', () => {
  assert.strictEqual(sanitizeForLog('a\rb'), 'ab');
  assert.strictEqual(sanitizeForLog('a\nb'), 'ab');
  assert.strictEqual(sanitizeForLog('a\r\nb'), 'ab');
  assert.strictEqual(sanitizeForLog('a\n\n\r\rb\r\n'), 'ab');
  assert.strictEqual(sanitizeForLog('\r\n\n\r'), '');
});

test('sanitizeForLog stringifies null and undefined', () => {
  assert.strictEqual(sanitizeForLog(null), 'null');
  assert.strictEqual(sanitizeForLog(undefined), 'undefined');
  assert.strictEqual(sanitizeForLog(''), '');
  assert.strictEqual(sanitizeForLog(200), '200');
});

test('sanitizeForLog handles control range boundaries', () => {
  assert.strictEqual(sanitizeForLog('\u001f'), '?');
  assert.strictEqual(sanitizeForLog('\u0000'), '?');
  assert.strictEqual(sanitizeForLog(' '), ' ');
  assert.strictEqual(sanitizeForLog('~'), '~');
  assert.strictEqual(sanitizeForLog('\u007f'), '?');
  assert.strictEqual(sanitizeForLog('\u0080'), '?');
  assert.strictEqual(sanitizeForLog('\u009f'), '?');
  assert.strictEqual(sanitizeForLog('\u00a0'), '\u00a0');
});

test('sanitizeForLog keeps non-control text', () => {
  assert.strictEqual(sanitizeForLog('接続できません ＡＢＣ'), '接続できません ＡＢＣ');
});
