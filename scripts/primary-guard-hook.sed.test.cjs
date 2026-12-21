'use strict';
/**
 * primary-guard-hook.sed.test
 *
 * A sed script made only of `s` commands is data: `../` inside its strings is not a path the
 * hook should resolve. Anything else (w, e, unknown options, unreadable quoting) stays denied.
 * Only calls the decision functions; nothing is executed.
 */
const test = require('node:test');
const assert = require('node:assert');
const { classify } = require('./primary-guard-hook.cjs');
const entry = require('./primary-guard-hook-entry.cjs');

const PRIMARY = 'C:\\Projects\\rapitas';
const WT = 'C:\\Projects\\rapitas\\.worktrees\\task-2160-aaaa';
const FILE = 'rapitas-backend/x.ts';
// NOTE: a quoted `../` is the shape the old resolver misread as a path; deny cases carry it so
// they can only pass by the script staying unrelaxed (a bare `s#../` is never resolved).
const Q = "'../../a'";

/** Classify with a pinned context so the result does not depend on the machine. */
function judge(command, over = {}) {
  return classify(command, {
    primaryRoot: PRIMARY,
    guardRepoRoot: 'c:/projects/rapitas',
    cwd: WT,
    ...over,
  });
}

function allowAll(commands, over) {
  for (const c of commands) assert.strictEqual(judge(c, over), null, c);
}

function denyAll(commands, over) {
  for (const c of commands) assert.strictEqual(judge(c, over), 'primary_mutation', c);
}

test('scene 1: s-only script with ../ in strings is allowed', () => {
  allowAll([
    `sed -i "s#'../../a'#'../../../a'#" ${FILE}`,
    `sed -i "s#'../../utils/ai-client/claude-cli-provider'#'../../../utils/ai-client/claude-cli-provider'#" rapitas-backend/services/ai/error-diagnosis/diagnose-error.ai-call-log.test.ts`,
  ]);
});

test('scene 1 with windows style cwd', () => {
  allowAll([`sed -i "s#'../../a'#'../../../a'#" ${FILE}`], { cwd: WT.replace(/\\/g, '/') });
});

test('scene 2: multiple -e s commands are allowed', () => {
  allowAll([
    `sed -i -e "s#../../a#b#g" -e "s#c#d#" ${FILE}`,
    `sed -i -e "s#${Q}#b#g" -e "s#c#${Q}#" ${FILE}`,
  ]);
});

test('scene 3: file operand reaching primary is denied', () => {
  denyAll([`sed -i "s#a#b#" ../../rapitas-backend/x.ts`, `sed -i "s#${Q}#b#" ../../x`]);
});

test('scene 4: w flag is denied', () => {
  denyAll([`sed -i "s#a#b#w ../../x" ${FILE}`, `sed -i "s#${Q}#b#w x" ${FILE}`]);
});

test('scene 5: non-s command is denied', () => {
  denyAll([`sed -i "s#../../a#b#;w ../../x" ${FILE}`, `sed -i "s#${Q}#b#;w x" ${FILE}`]);
});

test('scene 6: e command is denied', () => {
  denyAll([`sed -i "e touch ../../x" ${FILE}`, `sed -i "s#${Q}#b#;e touch x" ${FILE}`]);
});

test('scene 7: unclosed quote, $ and backtick are denied', () => {
  denyAll([
    `sed -i "s#${Q}#b# ${FILE}`,
    `sed -i "s#${Q}#$VAR#" ${FILE}`,
    `sed -i "s#${Q}#\`pwd\`#" ${FILE}`,
    `sed -i "s#${Q}#$(pwd)#" ${FILE}`,
  ]);
});

test('empty or missing script leaves segment unchanged', () => {
  denyAll([`sed -i "" ../../x`, `sed -i -e "" ../../x`, `sed -i ../../x`]);
});

test('s flags other than g i I p digits are denied', () => {
  denyAll([
    `sed -i "s#${Q}#b#e" ${FILE}`,
    `sed -i "s#${Q}#b#m" ${FILE}`,
    `sed -i "s#${Q}#b#M" ${FILE}`,
    `sed -i "s#${Q}#b#x" ${FILE}`,
    `sed -i "s#${Q}#b#gw x" ${FILE}`,
  ]);
});

test('allowed flags and options are allowed', () => {
  allowAll([
    `sed -n "s#${Q}#b#p" ${FILE}`,
    `sed -i "s#${Q}#b#2g" ${FILE}`,
    `sed -i "s#${Q}#b#I" ${FILE}`,
    `sed -i.bak "s#${Q}#b#" ${FILE}`,
  ]);
});

test('newline separated s commands are allowed', () => {
  allowAll([`sed -i "s#${Q}#b#\ns#${Q}#d#" ${FILE}`, `sed -i "s#${Q}#b#;s#c#d#;" ${FILE}`]);
});

test('escaped delimiters inside an s-only script are allowed', () => {
  allowAll([
    `sed -i "s#'../../a'\\#b#c#" ${FILE}`,
    `sed -i "s#'../../a'#b\\#c#" ${FILE}`,
    `sed -i 's#../../a\\#b#c#' ${FILE}`,
    `sed -i -E "s#'../../a'#b\\#c#g" ${FILE}`,
  ]);
});

test('an escaped delimiter cannot hide a w flag or a second command', () => {
  denyAll([
    `sed -i 's#a\\#b#g;s#w ../../x#y#' ${FILE}`,
    `sed -i "s#${Q}\\#b#g;s#w ../../x#y#" ${FILE}`,
    `sed -i "s#${Q}#b\\#c#w x" ${FILE}`,
  ]);
});

test('quoted options and escaped quotes are not guessed', () => {
  denyAll([
    `sed -i "s#${Q}#b#" "-e" "s#c#d#"`,
    `sed "-n" "s#${Q}#b#" "-s" ${FILE}`,
    `sed -i "s#${Q}#b#\\"" ${FILE}`,
    `sed -i -- "s#${Q}#b#" ${FILE}`,
  ]);
});

test('a missing -e operand and a positional script before -e are denied', () => {
  denyAll([`sed -i ../../x -e`, `sed -i "s#${Q}#b#" -e "s#c#d#" ../../x`]);
});

test('unknown sed options are denied', () => {
  denyAll([
    `sed -f ../../x ${FILE}`,
    `sed --file=../../x ${FILE}`,
    `sed -s "s#${Q}#b#" ${FILE}`,
    `sed -Ei "s#${Q}#b#" ${FILE}`,
    `sed -E -s "s#${Q}#b#" ${FILE}`,
    `sed --in-place "s#${Q}#b#" ${FILE}`,
  ]);
});

test('address and block syntax is denied', () => {
  denyAll([
    `sed -i "1,3s#${Q}#b#" ${FILE}`,
    `sed -i "{s#${Q}#b#}" ${FILE}`,
    `sed -i "!s#${Q}#b#" ${FILE}`,
  ]);
});

test('prefixed sed is not relaxed', () => {
  denyAll([`time sed -i "s#${Q}#b#" ${FILE}`, `xargs sed -i "s#${Q}#b#" ${FILE}`]);
});

test('absolute primary file operand stays denied', () => {
  denyAll([`sed -i "s#a#b#" C:/Projects/rapitas/x`, `sed -i "s#${Q}#b#" C:\\Projects\\rapitas\\x`]);
});

test('a glued -e script and a redirect stay denied', () => {
  denyAll([`sed -i -e"s#${Q}#b#" ${FILE}`, `sed -i "s#${Q}#b#" ${FILE} > ../../y`]);
});

test('a glob in an unquoted script is not relaxed', () => {
  denyAll([`sed -i s*${Q}*b* ${FILE}`]);
});

test('entry denies scene 3 and allows scene 1', () => {
  const previous = process.env.RAPITAS_PRIMARY_ROOT;
  process.env.RAPITAS_PRIMARY_ROOT = PRIMARY;
  try {
    const run = (command) =>
      entry.decision({ tool_name: 'Bash', tool_input: { command }, cwd: WT });
    assert.strictEqual(run(`sed -i "s#'../../a'#'../../../a'#" ${FILE}`), undefined);
    assert.strictEqual(
      run(`sed -i "s#a#b#" ../../rapitas-backend/x.ts`)?.hookSpecificOutput.permissionDecision,
      'deny',
    );
  } finally {
    if (previous === undefined) delete process.env.RAPITAS_PRIMARY_ROOT;
    else process.env.RAPITAS_PRIMARY_ROOT = previous;
  }
});
