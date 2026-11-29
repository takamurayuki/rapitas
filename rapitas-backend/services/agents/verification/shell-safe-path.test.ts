/**
 * shell-safe-path.test
 *
 * Which test paths may enter a shell command, and that every command builder
 * and the scope selection refuse the others (task 1610).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { buildRunnerCommand } from './file-scoped-runner';
import { buildNodeTestCommand } from './node-test-runner';
import {
  buildFileScopedCommand,
  buildScopedTestCommands,
  findUnsafeTestPaths,
} from './related-tests';
import { isShellSafePath, quoteTestPaths } from './shell-safe-path';

const NEXT_PATHS = ['src/app/tasks/[id]/x.test.tsx', 'src/app/(group)/y.test.tsx'];

let bunRoot: string;
let vitestRoot: string;

function put(root: string, file: string, content = ''): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

beforeAll(() => {
  bunRoot = mkdtempSync(join(tmpdir(), 'rapitas-shell-bun-'));
  vitestRoot = mkdtempSync(join(tmpdir(), 'rapitas-shell-vitest-'));
  put(bunRoot, 'package.json', '{"scripts":{"test":"bun test"}}');
  put(vitestRoot, 'package.json', '{"scripts":{"test":"vitest"}}');
  for (const file of [...NEXT_PATHS, 'src/x$case.test.ts']) put(vitestRoot, file);
});

afterAll(() => {
  rmSync(bunRoot, { recursive: true, force: true });
  rmSync(vitestRoot, { recursive: true, force: true });
});

describe('isShellSafePath', () => {
  test.each([
    ...['$', '`', '"', "'", '%', '!', '^', '&', '|', ';', '<', '>', '{', '}', '*', '?', '~'],
    ...['\n', '\r', '\t', '\\', 'あ'],
  ])('rejects a name containing %j', (char) => {
    expect(isShellSafePath(`scripts/x${char}y.test.cjs`)).toBe(false);
  });

  test.each([
    'scripts/a b.test.cjs',
    '@scope/a+b_c-1.test.mjs',
    'rapitas-frontend/src/app/tasks/[id]/x.test.tsx',
    'src/app/(group)/y.test.tsx',
  ])('accepts %s', (file) => {
    expect(isShellSafePath(file)).toBe(true);
  });

  test('rejects an empty path', () => {
    expect(isShellSafePath('')).toBe(false);
  });
});

describe('command builders', () => {
  const bad = 'src/x$case.test.ts';
  const thrown = /シェルで安全に渡せないパス.*x\$case/;

  test.each([
    ['quoteTestPaths', () => quoteTestPaths(['ok.test.ts', bad])],
    ['node', () => buildNodeTestCommand([bad])],
    ['bun', () => buildRunnerCommand(bunRoot, [bad])],
    ['vitest', () => buildRunnerCommand(vitestRoot, [bad])],
    ['file scoped', () => buildFileScopedCommand(bunRoot, [bad])],
  ])('%s throws with the reason and the path', (_label, build) => {
    expect(build).toThrow(thrown);
  });

  test.each([
    ['bun', () => buildRunnerCommand(bunRoot, NEXT_PATHS)],
    ['vitest', () => buildRunnerCommand(vitestRoot, NEXT_PATHS)],
    ['file scoped', () => buildFileScopedCommand(vitestRoot, NEXT_PATHS)],
  ])('%s keeps Next.js route paths quoted as before', (_label, build) => {
    expect(build()).toContain('"src/app/tasks/[id]/x.test.tsx" "src/app/(group)/y.test.tsx"');
  });
});

describe('scope selection', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.RAPITAS_VERIFY_TESTS;
    delete process.env.RAPITAS_VERIFY_TESTS;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.RAPITAS_VERIFY_TESTS;
    else process.env.RAPITAS_VERIFY_TESTS = saved;
  });

  test('unsafe paths are left out of the command and reported', () => {
    const files = ['src/x$case.test.ts', ...NEXT_PATHS];
    const commands = buildScopedTestCommands(vitestRoot, vitestRoot, files)!;
    expect(commands.join('\n')).not.toContain('x$case');
    for (const file of NEXT_PATHS) expect(commands.join('\n')).toContain(`"${file}"`);
    expect(findUnsafeTestPaths(vitestRoot, vitestRoot, files)).toEqual(['src/x$case.test.ts']);
  });

  test('Next.js route paths alone are not reported', () => {
    expect(findUnsafeTestPaths(vitestRoot, vitestRoot, NEXT_PATHS)).toEqual([]);
  });

  test('an unsafe node test alone never widens to the opt-in full suite', () => {
    process.env.RAPITAS_VERIFY_TESTS = '1';
    put(bunRoot, 'node/package.json', '{"scripts":{"test":"node --test"}}');
    put(bunRoot, 'node/scripts/x$case.test.cjs', "require('node:test');\n");
    const dir = join(bunRoot, 'node');
    expect(buildScopedTestCommands(dir, dir, ['scripts/x$case.test.cjs'])).toBeNull();
  });

  test('tests turned off reports nothing', () => {
    process.env.RAPITAS_VERIFY_TESTS = '0';
    expect(findUnsafeTestPaths(vitestRoot, vitestRoot, ['src/x$case.test.ts'])).toEqual([]);
  });
});
