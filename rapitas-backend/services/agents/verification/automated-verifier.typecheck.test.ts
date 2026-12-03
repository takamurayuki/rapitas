import { afterEach, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { typecheckProject } from './automated-verifier';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(source: string) {
  const root = mkdtempSync(join(tmpdir(), 'rapitas-typecheck-'));
  roots.push(root);
  const project = join(root, 'packages', 'backend');
  mkdirSync(join(project, 'node_modules', '.bin'), { recursive: true });
  mkdirSync(join(project, 'node_modules', 'bun-types'), { recursive: true });
  writeFileSync(join(project, 'node_modules', 'bun-types', 'index.d.ts'), '');
  // NOTE: The scoped run asks for `types: ['bun']`. Without a resolvable @types/bun
  // it ends in TS2688 and tsc runs a second time as a full check.
  mkdirSync(join(project, 'node_modules', '@types', 'bun'), { recursive: true });
  writeFileSync(join(project, 'node_modules', '@types', 'bun', 'index.d.ts'), '');
  writeFileSync(
    join(project, 'tsconfig.json'),
    // `lib` skips loading the DOM typings, which these checks never touch.
    JSON.stringify({
      compilerOptions: { strict: true, skipLibCheck: true, lib: ['es2022'] },
      include: ['*.ts'],
    }),
  );
  writeFileSync(join(project, 'changed.ts'), source);
  const compiler = require.resolve('typescript/bin/tsc');
  const windows = process.platform === 'win32';
  const bin = join(project, 'node_modules', '.bin', windows ? 'tsc.cmd' : 'tsc');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    bin,
    windows
      ? `@"${process.execPath}" "${compiler}" %*\r\n`
      : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(compiler)} "$@"\n`,
  );
  if (!windows) chmodSync(bin, 0o755);
  return { root, project };
}

// Only the full tsc run creates this directory, so it shows which path was taken.
const ranFullTsc = (project: string) => existsSync(join(project, '.rapitas-verify-cache'));

test('scoped monorepo typecheck actually detects a changed-file type error', async () => {
  const { root, project } = fixture('export const value: number = "wrong";');
  const result = await typecheckProject(project, root, ['packages/backend/changed.ts']);
  expect(result).toMatchObject({ ran: true, ok: false, errorCount: 1 });
  expect(result?.details).toContain('changed.ts');
  expect(ranFullTsc(project)).toBe(false);
}, 30000);

test('scoped monorepo typecheck accepts a correctly typed changed file', async () => {
  const { root, project } = fixture('export const value: number = 42;');
  const result = await typecheckProject(project, root, ['packages/backend/changed.ts']);
  expect(result).toMatchObject({ ran: true, ok: true, errorCount: 0 });
  expect(ranFullTsc(project)).toBe(false);
}, 30000);

test('compiler configuration errors cannot count as a successful check', async () => {
  const { root, project } = fixture('export const value: number = 42;');
  writeFileSync(
    join(project, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { invalidCompilerFlag: true }, include: ['*.ts'] }),
  );
  const result = await typecheckProject(project, root, ['packages/backend/changed.ts']);
  expect(result).toMatchObject({ ran: false, ok: false, unverifiable: true });
  expect(result?.details).toContain('TS5023');
  // The scoped run cannot be trusted here, so the fallback to a full run must happen.
  expect(ranFullTsc(project)).toBe(true);
}, 30000);
