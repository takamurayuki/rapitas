/**
 * named-tests.test
 *
 * Real-process tests (no testProject mock, no triage mock): an empty diff must
 * still run the tests the plan / criteria name and record the measurement.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Task 1059's schema-change gate reads the DB whenever a taskId is passed.
mock.module('../../../config/database', () => ({
  prisma: { task: { findUnique: () => Promise.resolve(null) } },
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('./runtime-verification-stage', () => ({
  runRuntimeVerificationStage: async () => null,
}));
const { runAutomatedVerification } = await import('./automated-verifier');
const { extractNamedTests, resolveNamedTests, scanNamedTests } = await import('./named-tests');

const PASSING = `const { test } = require('node:test');
const assert = require('node:assert');
test('one', () => assert.strictEqual(1, 1));
test('two', () => assert.strictEqual(2, 2));
`;
const FAILING = `const { test } = require('node:test');
const assert = require('node:assert');
test('red', () => assert.strictEqual(1, 2));
`;

let root: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: root,
    windowsHide: true,
    stdio: 'ignore',
  });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'named-tests-'));
  // NOTE: diffBaseRef tries develop first; any other initial branch costs extra `git merge-base` spawns.
  git('init', '--quiet', '-b', 'develop');
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","private":true}\n');
  writeFileSync(join(root, 'tests', 'ok.test.cjs'), PASSING);
  writeFileSync(join(root, 'tests', 'bad.test.cjs'), FAILING);
  git('add', '.');
  git('commit', '--quiet', '-m', 'fixture');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const testCheck = (r: Awaited<ReturnType<typeof runAutomatedVerification>>) =>
  r.checks.find((c) => c.name === 'test')!;

describe('extractNamedTests', () => {
  test('reads names with or without backticks, ignoring globs and duplicates', () => {
    const names = extractNamedTests([
      'run `tests/ok.test.cjs` and services/a/b.test.ts:12',
      'also tests/ok.test.cjs, plus *.test.ts and foo*.test.ts',
      null,
    ]);
    expect(names).toEqual(['tests/ok.test.cjs', 'services/a/b.test.ts']);
  });
});

const fence = (info: string, ...lines: string[]) => ['```' + info, ...lines, '```'].join('\n');
/** The line task 1815's plan really carried: one word, so the whole of it was rejected. */
const LINE_1815 =
  '{"version":1,"files":["rapitas-backend/scripts/ci-gate-tests.txt","rapitas-backend/services/workflow/auto-run/manifest-merge.git.test.ts"],"commands":["bun"],"externalHosts":[]}';
const DECLARATION = fence('json:plan-declaration', LINE_1815);
const BROKEN = '{"files":["t/hidden.test.cjs"]';
const TRAILING = '{"files":["t/a.test.ts",],}';
const PROSE_BAD = ['bad$ok.test.cjs', 'badあok.test.cjs', 'bad,ok.test.cjs', 't/bad,ok.test.cjs'];

// Task 1833. Rows about text that must STILL be scanned also carry a real declaration,
// so each one proves that stripping it leaves the rest of the body alone.
describe('scanNamedTests and machine-readable fences', () => {
  const rows: Array<{ name: string; body: string; names: string[]; rejected: string[] }> = [
    { name: 'declaration fence line is not rejected', body: DECLARATION, names: [], rejected: [] },
    {
      name: 'declared test files are not named tests',
      body: fence('json:plan-declaration', '{', '  "files": [', '    "t/a.test.ts"', '  ]', '}'),
      names: [],
      rejected: [],
    },
    {
      name: 'prose bad names stay rejected',
      body: [DECLARATION, ...PROSE_BAD.map((w) => w + ' を確認')].join('\n'),
      names: [],
      rejected: PROSE_BAD,
    },
    {
      name: 'only prose mentions are collected',
      body: ['t/before.test.ts を確認', DECLARATION, 't/after.test.ts を確認', DECLARATION].join(
        '\n',
      ),
      names: ['t/before.test.ts', 't/after.test.ts'],
      rejected: [],
    },
    {
      name: 'unreadable json fence is still scanned',
      body: [DECLARATION, fence('json:plan-declaration', BROKEN)].join('\n'),
      names: [],
      rejected: [BROKEN],
    },
    {
      name: 'non-json fence is still scanned',
      body: [
        DECLARATION,
        fence('bash', 'bun test t/a.test.ts'),
        fence('json criteria-review', '"t/b.test.ts"'),
      ].join('\n'),
      names: ['t/a.test.ts', 't/b.test.ts'],
      rejected: [],
    },
    {
      name: 'unclosed json fence is not stripped',
      body: [DECLARATION, '```json:plan-declaration', BROKEN, 't/after.test.ts'].join('\n'),
      names: ['t/after.test.ts'],
      rejected: [BROKEN],
    },
    {
      name: 'an unclosed json fence does not swallow the next declaration',
      body: ['```json:plan-declaration', 't/kept.test.ts', DECLARATION].join('\n'),
      names: ['t/kept.test.ts'],
      rejected: [],
    },
    {
      name: 'trailing comma json fence is stripped',
      body: fence('json:out-of-scope-criteria', TRAILING),
      names: [],
      rejected: [],
    },
    {
      name: 'crlf fence is stripped',
      body: (DECLARATION + '\nt/a.test.ts を確認\n').replace(/\n/g, '\r\n'),
      names: ['t/a.test.ts'],
      rejected: [],
    },
    { name: 'an empty body names nothing', body: '', names: [], rejected: [] },
    {
      name: 'body without fences is unchanged',
      body: 't/a.test.ts と bad$ok.test.cjs を確認',
      names: ['t/a.test.ts'],
      rejected: ['bad$ok.test.cjs'],
    },
  ];
  for (const row of rows) {
    test(row.name, () => {
      const { names, rejected } = scanNamedTests([row.body]);
      expect({ names, rejected }).toEqual({ names: row.names, rejected: row.rejected });
    });
  }
});

describe('resolveNamedTests', () => {
  test('resolves a suffix to the single tracked file and rejects escapes / misses', async () => {
    const r = await resolveNamedTests(root, [
      'ok.test.cjs',
      '../x.test.cjs',
      '/etc/x.test.cjs',
      'missing.test.cjs',
    ]);
    expect(r.files).toEqual(['tests/ok.test.cjs']);
    expect(r.unresolved).toHaveLength(3);
  });
});

describe('runAutomatedVerification with an empty diff', () => {
  test('records ran=true, counts and exit code for the named tests', async () => {
    const r = await runAutomatedVerification(root, {
      planContent: '検証対象: `tests/ok.test.cjs`',
    });
    expect(r.changedFiles).toEqual([]);
    const t = testCheck(r);
    expect(t).toMatchObject({ ran: true, ok: true, passedCount: 2, failedCount: 0, exitCode: 0 });
  }, 60000);

  test('reads names written in prose in the acceptance criteria (no backticks)', async () => {
    const r = await runAutomatedVerification(root, {
      acceptanceCriteria: ['tests/ok.test.cjs が通ること'],
    });
    expect(testCheck(r)).toMatchObject({ ran: true, ok: true, passedCount: 2 });
  }, 60000);

  test('a failing named test fails the check even though triage would call it pre-existing', async () => {
    const r = await runAutomatedVerification(root, {
      planContent: 'tests/bad.test.cjs を確認する',
    });
    const t = testCheck(r);
    expect(t.ran).toBe(true);
    expect(t.ok).toBe(false);
    expect(t.errorCount).toBeGreaterThan(0);
    expect(t.failedCount).toBe(1);
    expect(t.exitCode).not.toBe(0);
    expect(t.preExistingFailures).toBeUndefined();
    expect(r.ok).toBe(false);
  }, 60000);

  test('one missing name fails the check without running the rest', async () => {
    const r = await runAutomatedVerification(root, {
      planContent: '`tests/ok.test.cjs` と `tests/nope.test.cjs`',
    });
    const t = testCheck(r);
    expect(t.ok).toBe(false);
    expect(t.details).toContain('nope.test.cjs');
    expect(r.ok).toBe(false);
  }, 60000);

  test('a plan declaration neither blocks the prose names nor adds its own', async () => {
    const r = await runAutomatedVerification(root, {
      planContent: ['`tests/ok.test.cjs`', DECLARATION].join('\n'),
    });
    expect(testCheck(r)).toMatchObject({ ran: true, ok: true, passedCount: 2 });
  }, 60000);

  test('a plan that names tests only in its declaration leaves the check not-run', async () => {
    const r = await runAutomatedVerification(root, { planContent: DECLARATION });
    expect(testCheck(r)).toMatchObject({ ran: false, ok: true });
  }, 60000);

  test('with no named test the check stays not-run (unchanged behaviour)', async () => {
    const r = await runAutomatedVerification(root, { planContent: 'テストの名指しなし' });
    expect(testCheck(r)).toMatchObject({ ran: false, ok: true });
    expect(testCheck(r).passedCount).toBeUndefined();
  }, 60000);
});
