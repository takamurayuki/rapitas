/**
 * node-script-tests.test
 *
 * TypeScript files of `node:test` are run the way the project's own package.json
 * script runs them, and stay unrunnable when no script says how. Real files and
 * a real node process.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isNodeTestCommand, isNodeTestFile } from './node-test-runner';
import { findScriptImports } from './node-script-tests';
import { buildFileScopedCommand, buildScopedTestCommands } from './related-tests';
import { runMeasuredTest } from './verification-test-measurement';
import { findUnrunnable } from './unrunnable-tests';

const PASSING = `import test from 'node:test';
test('one', () => {});
test('two', () => {});
`;
const PRELOAD = "globalThis.PRELOADED = 'yes';\n";
/** Passes only when the script's preload really ran, as a UI test depending on an asset hook would. */
const NEEDS_PRELOAD = `import test from 'node:test';
import assert from 'node:assert/strict';
test('preloaded', () => { assert.equal((globalThis as { PRELOADED?: string }).PRELOADED, 'yes'); });
`;
const SCRIPT = 'node --import ./hooks/preload.mjs --test tests/*.test.ts tests/*.test.tsx';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project(scripts: Record<string, string>, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-node-script-'));
  dirs.push(dir);
  const all = {
    'package.json': JSON.stringify({ name: 'p', private: true, scripts }),
    'hooks/preload.mjs': PRELOAD,
    'tests/a.test.ts': PASSING,
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

const run = async (command: string, cwd: string) => {
  const res = spawnSync(command, { cwd, shell: true, encoding: 'utf8' });
  return { code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
};

describe('findScriptImports reads only a script it fully understands', () => {
  test.each([
    ['node with preloads', SCRIPT, ['./hooks/preload.mjs']],
    ['--import= form', 'node --import=tsx --test tests/*.test.ts', ['tsx']],
    ['the tsx command', 'tsx --test tests/*.test.ts', ['tsx']],
    ['a script naming the file', 'node --import tsx --test tests/a.test.ts', ['tsx']],
    ['no preload', 'node --test tests/*.test.ts', []],
  ] as Array<[string, string, string[]]>)('%s', (_label, script, expected) => {
    expect(findScriptImports(project({ 'test:product': script }), 'tests/a.test.ts')).toEqual(
      expected,
    );
  });

  test.each([
    ['another directory', 'node --import tsx --test other/*.test.ts'],
    ['another runner', 'vitest run tests/a.test.ts'],
    ['no --test', 'node --import tsx tests/a.test.ts'],
    ['a second command', 'node --test tests/*.test.ts && node x.js'],
    ['a flag that is not understood', 'node --conditions=dev --test tests/*.test.ts'],
    ['a preload the shell could act on', 'node --import $(x) --test tests/*.test.ts'],
    ['an environment variable', 'MODE=x node --test tests/*.test.ts'],
    ['a preload without a value', 'node --test tests/*.test.ts --import'],
  ])('null for %s', (_label, script) => {
    expect(findScriptImports(project({ test: script }), 'tests/a.test.ts')).toBeNull();
  });

  test('null when scripts disagree on how the file runs', () => {
    const dir = project({
      'test:a': 'node --import tsx --test tests/*.test.ts',
      'test:b': 'node --test tests/*.test.ts',
    });
    expect(findScriptImports(dir, 'tests/a.test.ts')).toBeNull();
  });
});

describe('which TypeScript files are node tests', () => {
  test('a covered file that loads node:test is one', () => {
    expect(isNodeTestFile(project({ t: SCRIPT }), 'tests/a.test.ts')).toBe(true);
  });

  test.each([
    ['no script covers it', {}, PASSING],
    ['it loads bun:test', { t: SCRIPT }, "import { test } from 'bun:test';\n"],
    ['it loads vitest too', { t: SCRIPT }, `${PASSING}import 'vitest';\n`],
    ['it loads no runner', { t: SCRIPT }, 'export {};\n'],
  ] as Array<[string, Record<string, string>, string]>)(
    'not one when %s',
    (_label, scripts, body) => {
      expect(isNodeTestFile(project(scripts, { 'tests/a.test.ts': body }), 'tests/a.test.ts')).toBe(
        false,
      );
    },
  );
});

describe('running and measuring', () => {
  test('a covered .test.ts is run with the script preload and its cases are counted', async () => {
    const dir = project({ t: SCRIPT }, { 'tests/b.test.ts': NEEDS_PRELOAD });
    const commands = buildScopedTestCommands(dir, dir, ['tests/a.test.ts', 'tests/b.test.ts']);
    expect(commands).toHaveLength(2);
    const counts: Array<number | undefined> = [];
    for (const command of commands!) {
      expect(isNodeTestCommand(command)).toBe(true);
      const measured = await runMeasuredTest(command, dir, 60_000, run);
      expect(measured.res.code, measured.res.stdout + measured.res.stderr).toBe(0);
      expect(measured.unreadableReason).toBeUndefined();
      counts.push(measured.passedCount);
    }
    expect(counts).toEqual([2, 1]);
  }, 60_000);

  test('a failing case is measured as failed', async () => {
    const body = `${PASSING}test('bad', () => { throw new Error('x'); });\n`;
    const dir = project({ t: SCRIPT }, { 'tests/a.test.ts': body });
    const [command] = buildScopedTestCommands(dir, dir, ['tests/a.test.ts'])!;
    const measured = await runMeasuredTest(command!, dir, 60_000, run);
    expect(measured.res.code).not.toBe(0);
    expect(measured).toMatchObject({ passedCount: 2, failedCount: 1 });
  }, 60_000);

  test('files that need different preloads are not put in one command', () => {
    const dir = project({ t: SCRIPT }, { 'tests/c.test.mjs': "import 'node:test';\n" });
    const command = buildFileScopedCommand(dir, ['tests/a.test.ts', 'tests/c.test.mjs'], 4);
    expect(command.split(' && ')).toHaveLength(2);
    expect(command).toContain('node --import ./hooks/preload.mjs --test');
  });

  test('findUnrunnable keeps naming a file no script covers', () => {
    const covered = project({ t: SCRIPT });
    expect(findUnrunnable(covered, new Map([[covered, ['tests/a.test.ts']]]))).toEqual([]);
    const bare = project({});
    expect(findUnrunnable(bare, new Map([[bare, ['tests/a.test.ts']]]))).toEqual([
      'tests/a.test.ts',
    ]);
  });
});
