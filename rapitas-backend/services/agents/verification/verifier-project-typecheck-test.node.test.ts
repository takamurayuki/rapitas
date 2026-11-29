/**
 * verifier-project-typecheck-test.node.test
 *
 * Runs testProject against real `node --test` processes in temp directories
 * (task 1610). Before the fix every case here got `null` (ran=false): the
 * packages have no `test` script and node:test files had no runner.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import * as triage from './test-triage';
import * as runner from './verify-command-runner';
import { mergeChecks } from './verifier-project-lint';
import { testProject } from './verifier-project-typecheck-test';

/** Real processes need far more than bun's default 5s budget. */
const TIMEOUT_MS = 60_000;
const ENV_KEYS = ['RAPITAS_VERIFY_TESTS', 'RAPITAS_TEST_TRIAGE'] as const;

const header = "const test = require('node:test');\nconst assert = require('node:assert');\n";
const passing = `${header}test('one', () => assert.ok(true));\ntest('two', () => assert.ok(true));\n`;
const failing = `${header}test('one', () => assert.ok(true));\ntest('broken', () => assert.strictEqual(1, 2));\n`;

let root: string;
let saved: Array<string | undefined>;

function put(file: string, content: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

beforeEach(() => {
  saved = ENV_KEYS.map((key) => process.env[key]);
  ENV_KEYS.forEach((key) => delete process.env[key]);
  root = mkdtempSync(join(tmpdir(), 'rapitas-node-test-gate-'));
  // No `test` script, like rapitas-desktop and the repository root.
  put('package.json', '{"name":"fixture"}');
  put('scripts/x.cjs', 'module.exports = 1;\n');
});

afterEach(() => {
  ENV_KEYS.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  });
  rmSync(root, { recursive: true, force: true });
});

describe('testProject with node --test files', () => {
  test(
    'root layout: a changed .cjs runs its test and reports the passed count',
    async () => {
      put('scripts/x.test.cjs', passing);
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ name: 'test', ran: true, ok: true, errorCount: 0 });
      expect(check?.passedCount).toBe(2);
    },
    TIMEOUT_MS,
  );

  test(
    'nested package layout (rapitas-desktop): .mjs tests and several files are summed',
    async () => {
      put('rapitas-desktop/package.json', '{"name":"desktop"}');
      put('rapitas-desktop/scripts/y.cjs', 'module.exports = 1;\n');
      put('rapitas-desktop/scripts/y.test.cjs', passing);
      put(
        'rapitas-desktop/scripts/y.extra.test.mjs',
        "import test from 'node:test';\ntest('three', () => {});\n",
      );
      const check = await testProject(join(root, 'rapitas-desktop'), root, [
        'rapitas-desktop/scripts/y.cjs',
      ]);
      expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0 });
      expect(check?.passedCount).toBe(3);
    },
    TIMEOUT_MS,
  );

  test(
    'a comment inside the require still runs the file without a test script',
    async () => {
      put(
        'scripts/x.test.cjs',
        "const test = require /* runner */ (/* c */ 'node:test');\n" + "test('one', () => {});\n",
      );
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0 });
      expect(check?.passedCount).toBe(1);
    },
    TIMEOUT_MS,
  );

  test(
    'a test that only requires a shared helper runs and is counted',
    async () => {
      put('scripts/helpers/test-utils.cjs', "module.exports = require('node:test');\n");
      put(
        'scripts/x.test.cjs',
        "const test = require('./helpers/test-utils.cjs');\ntest('one', () => {});\n",
      );
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0, passedCount: 1 });
    },
    TIMEOUT_MS,
  );

  test(
    'a test with a syntax error runs and fails the check',
    async () => {
      process.env.RAPITAS_TEST_TRIAGE = '0';
      put('scripts/x.test.cjs', `${header}const = ;\n`);
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
      expect(mergeChecks('test', [check!]).ok).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'a failing node test fails the check (triage off)',
    async () => {
      process.env.RAPITAS_TEST_TRIAGE = '0';
      put('scripts/x.test.cjs', failing);
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
      expect(check?.details).toContain('broken');
      expect(check?.passedCount).toBe(1);
      expect(mergeChecks('test', [check!]).ok).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'a new failure per triage fails the check, and only node tests are triaged',
    async () => {
      put('scripts/x.test.cjs', failing);
      const spy = spyOn(triage, 'triageTestFailures').mockResolvedValue({
        preExisting: [],
        newFailures: ['scripts/x.test.cjs'],
      });
      try {
        const check = await testProject(root, root, ['scripts/x.cjs']);
        expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
        expect(spy.mock.calls[0]?.[2]).toEqual(['scripts/x.test.cjs']);
      } finally {
        spy.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  test.each([
    ['no tests at all', "require('node:test');\n"],
    ['every test skipped', `${header}test.skip('s', () => {});\n`],
  ])(
    '%s: ran, not ok, with a reason and no passed count',
    async (_label, content) => {
      put('scripts/x.test.cjs', content);
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
      expect(check?.details).toContain('test count unreadable');
      expect(check?.passedCount).toBeUndefined();
      expect(mergeChecks('test', [check!]).ok).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    'triage finding no failure cannot turn an unreadable run into a success',
    async () => {
      // One file fails (so triage is consulted), the other defines no test.
      put('scripts/x.test.cjs', failing);
      put('scripts/x.empty.test.cjs', "require('node:test');\n");
      const spy = spyOn(triage, 'triageTestFailures').mockResolvedValue({
        preExisting: [],
        newFailures: [],
      });
      try {
        const check = await testProject(root, root, ['scripts/x.cjs']);
        expect(check).toMatchObject({ ran: true, ok: false });
        expect(check!.errorCount).toBeGreaterThanOrEqual(1);
        expect(check?.details).toContain('test count unreadable');
        expect(check?.passedCount).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    },
    TIMEOUT_MS,
  );

  test(
    'only the tests of the changed file run, never the whole directory',
    async () => {
      put('scripts/x.test.cjs', passing);
      put(
        'scripts/y.test.cjs',
        `${header}require('fs').writeFileSync(require('path').join(__dirname, 'ran-y'), '');\n` +
          "test('must not run', () => assert.fail());\n",
      );
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0 });
      expect(check?.passedCount).toBe(2);
      expect(existsSync(join(root, 'scripts', 'ran-y'))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test.each([
    ['no lockfile', null],
    ['pnpm-lock.yaml', 'pnpm-lock.yaml'],
    ['yarn.lock', 'yarn.lock'],
  ])(
    'mixed scope (%s): the unrunnable test is recorded and never counted',
    async (_label, lockfile) => {
      process.env.RAPITAS_VERIFY_TESTS = '1';
      put('package.json', '{"scripts":{"test":"node --test"}}');
      if (lockfile) put(lockfile, '');
      put('scripts/x.test.cjs', passing);
      put('scripts/y.cjs', 'module.exports = 1;\n');
      put('scripts/y.test.ts', "import 'bun:test';\n");

      const check = await testProject(root, root, ['scripts/x.cjs', 'scripts/y.cjs']);

      expect(check).toMatchObject({ ran: true, ok: true, errorCount: 0, passedCount: 2 });
      expect(check?.notRunTests).toEqual(['scripts/y.test.ts']);
      const merged = mergeChecks('test', [check!]);
      expect(merged).toMatchObject({ ok: true, passedCount: 2 });
      expect(merged.notRunTests).toEqual(['scripts/y.test.ts']);
      for (const details of [check!.details, merged.details]) {
        expect(details).toStartWith('scripts/y.test.ts: 実行していません');
        expect(details).toContain('ランナーがファイル単位に対応していない');
      }
    },
    TIMEOUT_MS,
  );

  test('RAPITAS_VERIFY_TESTS=0 skips node tests too', async () => {
    process.env.RAPITAS_VERIFY_TESTS = '0';
    put('scripts/x.test.cjs', passing);
    expect(await testProject(root, root, ['scripts/x.cjs'])).toBeNull();
  });
});

describe('errorCount counts a failed and unreadable run once', () => {
  const file = 'scripts/x.test.cjs';
  const only = { preExisting: [] as string[], newFailures: [] as string[] };

  describe.each([
    ['node cannot start', 1, ''],
    ['the run times out', 124, ''],
    ['the process is killed mid-report', 1, 'TAP version 13\nok 1 - one\n'],
  ])('%s', (_run, code, report) => {
    test.each([
      ['triage off', undefined],
      ['a new failure', { ...only, newFailures: [file] }],
      ['pre-existing', { ...only, preExisting: [file] }],
      ['indeterminate', null],
    ])('%s', async (_mode, outcome) => {
      if (outcome === undefined) process.env.RAPITAS_TEST_TRIAGE = '0';
      put(file, passing);
      const spies = [
        spyOn(runner, 'runCmd').mockImplementation(async (command: string) => {
          const out = command.match(/destination="([^"]+)"/)?.[1];
          if (out && report) writeFileSync(out, report);
          return { code, stdout: '', stderr: '' };
        }),
        spyOn(triage, 'triageTestFailures').mockResolvedValue(outcome ?? null),
      ];
      try {
        const check = await testProject(root, root, ['scripts/x.cjs']);
        expect(check).toMatchObject({ ran: true, ok: false, errorCount: 1 });
        expect(check?.details).toContain('test count unreadable');
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
    });
  });

  test(
    'a readable failure and a separate unreadable run are two',
    async () => {
      process.env.RAPITAS_TEST_TRIAGE = '0';
      put(file, failing);
      put('scripts/x.empty.test.cjs', "require('node:test');\n");
      const check = await testProject(root, root, ['scripts/x.cjs']);
      expect(check).toMatchObject({ ran: true, ok: false, errorCount: 2 });
    },
    TIMEOUT_MS,
  );
});
