'use strict';
/**
 * primary-guard-hook-hints.test
 *
 * The extra deny-message sentence for sed/jq commands whose quoted `../` was read as a path.
 * Pure string logic; nothing is executed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { quotedDotDotHint } = require('./primary-guard-hook-hints.cjs');
const { decision, classify } = require('./primary-guard-hook.cjs');

const PRIMARY = 'C:\\Projects\\rapitas';
const WT = 'C:\\Projects\\rapitas\\.worktrees\\task-2162-45f6d139';
const ctx = { primaryRoot: PRIMARY, projectDir: WT, guardRepoRoot: 'c:/projects/rapitas', cwd: WT };
// Same shape as the task 2162 denial: a variable operand keeps the s-only sed from being blanked.
const SED_2162 = `f=a/b.test.ts\nsed -i "s|^mock.module('../x|mock.module('../../x|" "$f"`;
const reasonOf = (command) =>
  decision({ tool_name: 'Bash', cwd: WT, tool_input: { command } }, ctx)?.hookSpecificOutput
    ?.permissionDecisionReason;

test('hints returns empty for non-string and empty command', () => {
  for (const c of [undefined, null, 42, {}, '']) assert.equal(quotedDotDotHint(c, true), '');
});

test('hints added for sed with viaRelative', () => {
  const hint = quotedDotDotHint(SED_2162, true);
  assert.match(hint, /quoted/i);
  assert.match(hint, /Edit/);
});

test('hints added for jq with viaRelative', () => {
  assert.notEqual(quotedDotDotHint(`jq -n '{p:"../x"}'`, true), '');
});

test('hints not added when not viaRelative', () => {
  assert.equal(quotedDotDotHint(SED_2162, false), '');
});

test('hints not added without sed or jq', () => {
  assert.equal(quotedDotDotHint('rm -rf ../../x', true), '');
});

test('hints case-insensitive tool match', () => {
  assert.notEqual(quotedDotDotHint('SED -i s/a/b/ ../../x', true), '');
});

test('hints respects word boundary', () => {
  assert.equal(quotedDotDotHint('used ../../x; jquery ../..', true), '');
});

test('hints ignores a tool name inside a path element', () => {
  assert.equal(quotedDotDotHint('cat ../../.worktrees/perl-cache/x', true), '');
  assert.equal(quotedDotDotHint('cat ../../sed-notes ../../a.jq', true), '');
});

test('decision denies task 2162 style sed with hint', () => {
  assert.notEqual(classify(SED_2162, ctx), null);
  const reason = reasonOf(SED_2162);
  assert.match(reason, /Command rejected: it modifies the primary checkout/);
  assert.match(reason, /quoted/i);
});

test('decision keeps existing reasons unchanged for other kinds', () => {
  const reason = reasonOf('bunx prisma generate');
  assert.doesNotMatch(reason, /quoted/i);
  const rm = reasonOf('rm -rf ../../x');
  assert.doesNotMatch(rm, /quoted/i);
});
