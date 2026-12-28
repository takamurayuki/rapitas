'use strict';
/**
 * primary-guard-hook-hints.test
 *
 * The extra deny-message text: the quoted `../` sentence and the init SQL generator exception.
 * Pure string logic; nothing is executed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { quotedDotDotHint, initSqlHint, notRunHint } = require('./primary-guard-hook-hints.cjs');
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

// Task 2208: the task 2202 denial (the log keeps only 200 chars; the tail here is a plausible rest
// with an arrow `=>`, which the classifier counts as a redirect-like write token) came from `node -e` whose quoted import path held `../../`.
const NODE_2202 = `node -e "const fs=require('fs'); let p='rapitas-backend/routes/self-learning/learning.ts',s=fs.readFileSync(p,'utf8'); s=s.replace(\\" const { getComparisonModel } =\\n await import('../../services/x');\",\"...\"); [p].forEach(q => fs.writeFileSync(q,s))"`;

test('quotedDotDotHint returns empty for empty or non-string command', () => {
  for (const c of [undefined, null, 7, '']) assert.equal(quotedDotDotHint(c, true), '');
});

test('quotedDotDotHint appends for node -e with quoted dotdot', () => {
  const hint = quotedDotDotHint(NODE_2202, true);
  assert.match(hint, /node -e/);
  assert.match(hint, /Edit tool/);
  assert.notEqual(quotedDotDotHint(`node --eval "x('../a')"`, true), '');
  assert.notEqual(quotedDotDotHint(`cd a && node -p "'../a'"`, true), '');
});

test('quotedDotDotHint appends for python -c and python3 -c', () => {
  assert.match(quotedDotDotHint(`python -c "open('../x')"`, true), /python -c/);
  assert.notEqual(quotedDotDotHint(`python3 -c "open('../x')"`, true), '');
  assert.notEqual(quotedDotDotHint(`py -c "open('../x')"`, true), '');
});

test('quotedDotDotHint ignores node without -e and path elements', () => {
  assert.equal(quotedDotDotHint('node script.js ../../x', true), '');
  assert.equal(quotedDotDotHint('cat ../../node_modules/.bin/node-x -e', true), '');
  assert.equal(quotedDotDotHint('python script.py ../../x', true), '');
  assert.equal(quotedDotDotHint('cat ../../python-notes -c', true), '');
});

test('quotedDotDotHint skips when not via relative', () => {
  assert.equal(quotedDotDotHint(NODE_2202, false), '');
});

test('quotedDotDotHint is case-insensitive', () => {
  assert.notEqual(quotedDotDotHint(`NODE.EXE -E "'../x'"`, true), '');
});

test('quotedDotDotHint accepts node.exe', () => {
  assert.notEqual(quotedDotDotHint(`node.exe -e "'../x'"`, true), '');
});

test('hook denies 2202-shaped node -e command and reason carries the new hint', () => {
  assert.notEqual(classify(NODE_2202, ctx), null);
  const reason = reasonOf(NODE_2202);
  assert.match(reason, /Command rejected: it modifies the primary checkout/);
  assert.match(reason, /node -e/);
});

test('quotedDotDotHint appends for flags before the eval flag and glued program text', () => {
  assert.notEqual(quotedDotDotHint(`node --max-old-space-size=4096 -e "'../x'"`, true), '');
  assert.notEqual(quotedDotDotHint(`node --eval="'../x'"`, true), '');
  assert.notEqual(quotedDotDotHint(`node -e"'../x'"`, true), '');
  assert.notEqual(quotedDotDotHint(`python -u -c "open('../x')"`, true), '');
  assert.notEqual(quotedDotDotHint(`python3 -c"open('../x')"`, true), '');
});

test('quotedDotDotHint stays fast on a long run of option-like words (no ReDoS)', () => {
  const start = Date.now();
  quotedDotDotHint(`\tnode${' -- -'.repeat(5000)} x`, true);
  quotedDotDotHint(`py${' -a-'.repeat(5000)} x`, true);
  assert.ok(Date.now() - start < 1000);
});

// Task 2274: task 2225 was denied on `db:prepare:postgres-init` and then patched the generated
// files with the edit tool, because no message named the allowed generator script.
const DENIED_2225 =
  'bun run scripts/generate-sqlite-prisma-schema.cjs && bun run scripts/generate-sqlite-init-sql.cjs && bun run db:prepare:postgres-init; echo "exit=$?"; git status --short';
const GENERATORS = /generate-sqlite-init-sql\.cjs[\s\S]*generate-postgres-init-sql\.cjs/;
const INIT_SQL_MARK = /Exception for init SQL only/;

test('initSqlHint returns empty for empty or non-string command', () => {
  for (const c of [undefined, null, 0, {}, '']) assert.equal(initSqlHint(c, 'prisma'), '');
});

test('hook denies db:prepare:postgres-init and names the generator', () => {
  assert.equal(classify(DENIED_2225, ctx), 'prisma');
  const reason = reasonOf(DENIED_2225);
  assert.match(reason, /Command rejected: prisma generate/);
  assert.match(reason, INIT_SQL_MARK);
  assert.match(reason, GENERATORS);
  assert.match(reason, /Bash: `\(cd rapitas-backend && node /);
  assert.match(reason, /PowerShell: `Push-Location rapitas-backend -ErrorAction Stop/);
  assert.match(reason, /if a script fails, record the error in verify\.md/);
});

test('hook denies db:prepare:sqlite and names the generator', () => {
  const command = 'bun run db:prepare:sqlite';
  assert.equal(classify(command, ctx), 'prisma');
  assert.match(reasonOf(command), INIT_SQL_MARK);
  assert.match(reasonOf(command), GENERATORS);
});

test('initSqlHint ignores other db scripts', () => {
  for (const c of ['bun run db:prepare', 'bun run db:generate:sqlite', 'bun run db:push'])
    assert.equal(initSqlHint(c, 'prisma'), '', c);
});

test('prisma generate denial carries no init SQL hint', () => {
  const reason = reasonOf('bunx prisma generate');
  assert.match(reason, /Command rejected: prisma generate/);
  assert.doesNotMatch(reason, INIT_SQL_MARK);
});

test('initSqlHint skips other kinds', () => {
  for (const kind of ['primary_mutation', 'package_install', undefined])
    assert.equal(initSqlHint('bun run db:prepare:sqlite', kind), '');
});

test('advised generator commands are not denied', () => {
  const hint = reasonOf(DENIED_2225).split(INIT_SQL_MARK)[1];
  const advised = [...hint.matchAll(/(?:Bash: |PowerShell: |and )`([^`]+)`/g)].map((m) => m[1]);
  assert.equal(advised.length, 3);
  for (const command of advised) assert.equal(classify(command, ctx), null, command);
});

test('initSqlHint is case-insensitive', () => {
  assert.match(initSqlHint('BUN RUN DB:PREPARE:SQLITE', 'prisma'), INIT_SQL_MARK);
});

// Task 2364: task 2362 chained a heredoc append with a denied `node -e`, redid only the latter and
// ran the tests without the appended cases, because no message said the whole call never ran.
const NOT_RUN_MARK = /No part of this rejected call ran/;

test('notRunHint returns empty for missing or unknown kind', () => {
  for (const kind of [undefined, null, '', 'unknown']) assert.equal(notRunHint(kind), '');
});

test('notRunHint appends only for primary_mutation', () => {
  assert.match(notRunHint('primary_mutation'), NOT_RUN_MARK);
  for (const kind of ['primary_readonly', 'prisma', 'process_kill', 'package_install'])
    assert.equal(notRunHint(kind), '', kind);
});

test('not-run sentence is added without a relative path', () => {
  const command = `git -C ${PRIMARY} commit -m x`;
  assert.equal(classify(command, ctx), 'primary_mutation');
  assert.match(reasonOf(command), NOT_RUN_MARK);
});

test('other deny kinds carry no not-run sentence', () => {
  for (const [command, kind] of [
    ['bunx prisma generate', 'prisma'],
    [DENIED_2225, 'prisma'],
    ['taskkill /F /IM bun.exe', 'process_kill'],
  ]) {
    assert.equal(classify(command, ctx), kind, command);
    assert.doesNotMatch(reasonOf(command), NOT_RUN_MARK, command);
  }
});

test('not-run sentence applies to PowerShell denials', () => {
  const command = `Set-Content -Path ${PRIMARY}\\x.txt -Value y`;
  const reason = decision({ tool_name: 'PowerShell', cwd: WT, tool_input: { command } }, ctx)
    ?.hookSpecificOutput?.permissionDecisionReason;
  assert.match(reason, /modifies the primary checkout/);
  assert.match(reason, NOT_RUN_MARK);
});

test('hook denies 2362-shaped compound command and says no part ran', () => {
  const command = `cat >> a/b.test.ts <<'EOF'\ndescribe('x', () => {});\nEOF\n${NODE_2202}`;
  assert.equal(classify(command, ctx), 'primary_mutation');
  const reason = reasonOf(command);
  assert.match(reason, NOT_RUN_MARK);
  assert.match(reason, /heredoc appends/);
  assert.match(reason, /replace only the rejected part with an allowed form/);
});
