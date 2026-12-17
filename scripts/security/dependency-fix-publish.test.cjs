/**
 * dependency-fix-publish.test (#1974)
 *
 * The write job's independence (a failed PR must not skip the issue), its handling of
 * files a patch creates, and the pure "only the bumped packages moved" check.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const run = require('./dependency-fix-run.cjs');
const { unrelatedChanges } = require('./dependency-fix-scope.cjs');

const PLAN = {
  outcome: 'success',
  createPr: true,
  branch: 'deps/security-fix-0123456789ab',
  bumps: [
    { scope: 'frontend', pkg: 'vite', ghsa: ['G'], installedVersion: '7.3.7', minVersion: '7.3.8' },
  ],
  issueRows: [
    { ghsa: 'G2', pkg: 'p', installedVersion: '1.0.0', fixedVersion: null, scope: 'backend' },
  ],
  closeIssue: false,
};
const env = { DEPENDENCY_FIX_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };

function outDir() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'depfix-pub-'));
  fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify(PLAN));
  fs.writeFileSync(path.join(out, 'fix.patch'), 'PATCH');
  return out;
}
const okExec =
  (calls, names = '') =>
  (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    return { status: 0, stdout: args.includes('--name-only') ? names : '' };
  };

test('a failed PR does not keep the issue from being updated', async () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr' && args[1] === 'create') throw new Error('create refused');
    return '[]';
  };
  await assert.rejects(run.publish({ env, exec: okExec([]), gh, out: outDir() }), /create refused/);
  assert.ok(calls.some((c) => c.startsWith('issue create')));
});

test('a failed issue update does not undo the PR and still fails the run', async () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'issue') throw new Error('issue refused');
    return '[]';
  };
  await assert.rejects(run.publish({ env, exec: okExec([]), gh, out: outDir() }), /issue refused/);
  assert.ok(calls.some((c) => c.startsWith('pr create')));
});

test('files created by the patch are staged before the allow-list check', async () => {
  const calls = [];
  // The listing only shows the new file once it is staged (`--cached`).
  const exec = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const listed = args.includes('--name-only') && args.includes('--cached');
    return { status: 0, stdout: listed ? 'rapitas-frontend/src/new-file.ts\n' : '' };
  };
  await assert.rejects(
    run.publish({ env, exec, gh: () => '[]', out: outDir() }),
    /rapitas-frontend\/src\/new-file\.ts/,
  );
  assert.ok(calls.indexOf('git add -A') < calls.indexOf('git diff --cached --name-only'));
  assert.ok(!calls.some((c) => c.includes('commit') || c.startsWith('git push origin deps')));
});

const lock = (...entries) =>
  `packages:\n\n${entries.map((e) => `  '${e}':\n    resolution: {}\n`).join('')}`;

test('unrelatedChanges: manifests compare per dependency name', () => {
  const m = (deps, overrides) => JSON.stringify({ devDependencies: deps, pnpm: { overrides } });
  const allowed = new Set(['vite']);
  const base = m({ vite: '^7.3.7', a: '1.0.0' }, { x: '1.0.0' });
  const file = 'rapitas-frontend/package.json';
  assert.deepEqual(
    unrelatedChanges({
      file,
      before: base,
      after: m({ vite: '^7.3.8', a: '1.0.0' }, { x: '1.0.0' }),
      allowed,
    }),
    [],
  );
  assert.deepEqual(
    unrelatedChanges({
      file,
      before: base,
      after: m({ vite: '^7.3.8', a: '2.0.0' }, { x: '1.0.0' }),
      allowed,
    }),
    ['a'],
  );
  assert.deepEqual(
    unrelatedChanges({
      file,
      before: base,
      after: m({ vite: '^7.3.8', a: '1.0.0' }, { x: '2.0.0' }),
      allowed,
    }),
    ['x'],
  );
});

test('unrelatedChanges: lockfiles, scoped names, bun and CRLF', () => {
  const allowed = new Set(['vite']);
  const pnpm = 'rapitas-frontend/pnpm-lock.yaml';
  const before = lock('@scope/a@1.0.0', 'vite@7.3.7');
  assert.deepEqual(
    unrelatedChanges({ file: pnpm, before, after: lock('@scope/a@1.1.0', 'vite@7.3.8'), allowed }),
    ['@scope/a'],
  );
  assert.deepEqual(
    unrelatedChanges({ file: pnpm, before, after: lock('@scope/a@1.0.0', 'vite@7.3.8'), allowed }),
    [],
  );
  assert.deepEqual(
    unrelatedChanges({ file: pnpm, before, after: before.replace(/\n/g, '\r\n'), allowed }),
    [],
  );
  const bun = (a) => `{"packages": {"a": ["a@${a}", "", {}], "vite": ["vite@7.3.7", "", {}]}}`;
  assert.deepEqual(
    unrelatedChanges({
      file: 'rapitas-backend/bun.lock',
      before: bun('1.0.0'),
      after: bun('2.0.0'),
      allowed,
    }),
    ['a'],
  );
});

test('unrelatedChanges: unreadable content is not confirmed as limited', () => {
  const file = 'rapitas-frontend/package.json';
  assert.deepEqual(
    unrelatedChanges({ file, before: '{}', after: '{not json', allowed: new Set() }),
    [file],
  );
  assert.deepEqual(
    unrelatedChanges({ file: 'pnpm-workspace.yaml', before: 'a', after: 'b', allowed: new Set() }),
    ['pnpm-workspace.yaml'],
  );
});

test('issue body escapes backslashes before pipes', () => {
  const body = run.renderIssueBody([
    {
      ghsa: 'G',
      pkg: 'a\\|b',
      installedVersion: '1.0.0',
      fixedVersion: '2.0.0',
      scope: 'frontend',
      reason: 'x',
    },
  ]);
  // Input `a\|b` must become `a\\\|b`: the backslash is doubled, then the pipe is escaped.
  assert.ok(body.includes('a\\\\\\|b'));
});
