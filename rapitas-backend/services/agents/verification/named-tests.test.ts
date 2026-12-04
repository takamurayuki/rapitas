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
const { extractNamedTests, resolveNamedTests } = await import('./named-tests');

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

  test('with no named test the check stays not-run (unchanged behaviour)', async () => {
    const r = await runAutomatedVerification(root, { planContent: 'テストの名指しなし' });
    expect(testCheck(r)).toMatchObject({ ran: false, ok: true });
    expect(testCheck(r).passedCount).toBeUndefined();
  }, 60000);
});
