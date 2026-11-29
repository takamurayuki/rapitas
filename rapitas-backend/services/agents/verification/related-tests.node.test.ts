/**
 * related-tests.node.test
 *
 * Pins that the opt-in full suite (RAPITAS_VERIFY_TESTS=1) is never added once
 * a `node:test` file is in scope, and that the tests which then cannot run are
 * listed, for each package manager (task 1610).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildScopedTestCommands, findNotRunTests } from './related-tests';

const FULL_SUITE_COMMANDS = ['npm run test', 'pnpm run test', 'yarn run test'];

let root: string;
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.RAPITAS_VERIFY_TESTS;
  process.env.RAPITAS_VERIFY_TESTS = '1';
  root = mkdtempSync(join(tmpdir(), 'rapitas-related-node-'));
  mkdirSync(join(root, 'scripts'));
  // Neither bun nor vitest, so non-node files would take the full-suite path.
  writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
  writeFileSync(join(root, 'scripts', 'x.cjs'), 'module.exports = 1;\n');
  writeFileSync(join(root, 'scripts', 'x.test.cjs'), "require('node:test');\n");
});

afterEach(() => {
  if (saved === undefined) delete process.env.RAPITAS_VERIFY_TESTS;
  else process.env.RAPITAS_VERIFY_TESTS = saved;
  rmSync(root, { recursive: true, force: true });
});

describe('buildScopedTestCommands with a node-only scope and the opt-in flag', () => {
  test.each([
    ['no lockfile', null],
    ['pnpm-lock.yaml', 'pnpm-lock.yaml'],
    ['yarn.lock', 'yarn.lock'],
  ])('%s: only the node command, no full-suite command', (_label, lockfile) => {
    if (lockfile) writeFileSync(join(root, lockfile), '');

    const commands = buildScopedTestCommands(root, root, ['scripts/x.cjs']);

    for (const fullSuite of FULL_SUITE_COMMANDS) expect(commands).not.toContain(fullSuite);
    expect(commands).toHaveLength(1);
    expect(commands![0]).toMatch(/^node --test( --test-concurrency=\d+)? "scripts\/x\.test\.cjs"$/);
  });
});

describe('node tests mixed with files the runner cannot scope, opt-in on', () => {
  beforeEach(() => {
    writeFileSync(join(root, 'scripts', 'y.cjs'), 'module.exports = 1;\n');
    writeFileSync(join(root, 'scripts', 'y.test.ts'), "import 'bun:test';\n");
  });

  const changed = ['scripts/x.cjs', 'scripts/y.cjs'];

  test.each([
    ['no lockfile', null],
    ['pnpm-lock.yaml', 'pnpm-lock.yaml'],
    ['yarn.lock', 'yarn.lock'],
  ])('%s: node command only, and the other test is listed as not run', (_label, lockfile) => {
    if (lockfile) writeFileSync(join(root, lockfile), '');

    const commands = buildScopedTestCommands(root, root, changed);

    for (const fullSuite of FULL_SUITE_COMMANDS) expect(commands).not.toContain(fullSuite);
    expect(commands).toHaveLength(1);
    expect(commands![0]).toMatch(/^node --test( --test-concurrency=\d+)? "scripts\/x\.test\.cjs"$/);
    expect(findNotRunTests(root, root, changed)).toEqual(['scripts/y.test.ts']);
  });

  test('without a test script the other test is listed too', () => {
    writeFileSync(join(root, 'package.json'), '{"name":"fixture"}');
    expect(findNotRunTests(root, root, changed)).toEqual(['scripts/y.test.ts']);
  });

  test('nothing is listed when it can run, when tests are off, or without node tests', () => {
    expect(findNotRunTests(root, root, ['scripts/x.cjs'])).toEqual([]);
    expect(findNotRunTests(root, root, ['scripts/y.cjs'])).toEqual([]);
    process.env.RAPITAS_VERIFY_TESTS = '0';
    expect(findNotRunTests(root, root, changed)).toEqual([]);
    process.env.RAPITAS_VERIFY_TESTS = '1';
    writeFileSync(join(root, 'package.json'), '{"scripts":{"test":"bun test"}}');
    expect(findNotRunTests(root, root, changed)).toEqual([]);
    expect(buildScopedTestCommands(root, root, changed)).toHaveLength(2);
  });
});
