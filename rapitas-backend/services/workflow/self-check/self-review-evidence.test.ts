/**
 * self-review-evidence.test (task 1587)
 *
 * A finding survives only when its file and line exist inside the worktree.
 * Real temporary files, no mocks.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { annotatePatchLines, checkLocation, readFileState } from './self-review-evidence';

let root = '';
let wt = '';
const BODY = 'one\ntwo\nthree\n';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sr-evidence-'));
  wt = join(root, 'wt');
  mkdirSync(join(wt, 'src'), { recursive: true });
  mkdirSync(join(root, 'outside'));
  writeFileSync(join(wt, 'src', 'a.ts'), BODY);
  writeFileSync(join(wt, 'no-newline.ts'), 'one\ntwo');
  writeFileSync(join(wt, 'empty.ts'), '');
  writeFileSync(join(wt, 'big.ts'), 'x'.repeat(2 * 1024 * 1024 + 1));
  writeFileSync(join(root, 'outside', 'secret.ts'), 'secret\n');
  symlinkSync(join(root, 'outside'), join(wt, 'link'), 'junction');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('annotatePatchLines', () => {
  test('numbers added and context lines with new-file numbers, not removed lines', () => {
    const patch = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +10,3 @@',
      ' keep',
      '-gone',
      '+added',
      ' tail',
      '@@ -20 +40 @@',
      '+++counter;',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    expect(annotatePatchLines(patch).split('\n')).toEqual([
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +10,3 @@',
      '10| keep',
      '-gone',
      '11|+added',
      '12| tail',
      '@@ -20 +40 @@',
      '40|+++counter;',
      '\\ No newline at end of file',
      '',
    ]);
  });

  test('empty patch stays empty', () => {
    expect(annotatePatchLines('')).toBe('');
  });
});

describe('checkLocation', () => {
  test('first and last line return the sha256 of the file', async () => {
    expect(await checkLocation(wt, 'src/a.ts', 1)).toBe(sha(BODY));
    expect(await checkLocation(wt, 'src/a.ts', 3)).toBe(sha(BODY));
    expect(await checkLocation(wt, 'no-newline.ts', 2)).toBe(sha('one\ntwo'));
  });

  test.each([
    ['line 0', 'src/a.ts', 0],
    ['one past the last line (trailing newline is not a line)', 'src/a.ts', 4],
    ['fractional line', 'src/a.ts', 1.5],
    ['empty file', 'empty.ts', 1],
    ['missing file', 'src/none.ts', 1],
    ['parent traversal', '../outside/secret.ts', 1],
    ['junction leading outside the worktree', 'link/secret.ts', 1],
    ['directory', 'src', 1],
    ['over 2MB', 'big.ts', 1],
    ['empty path', '', 1],
  ])('%s → null', async (_name, file, line) => {
    expect(await checkLocation(wt, file, line)).toBeNull();
  });

  test('absolute path → null even when it points inside the worktree', async () => {
    expect(await checkLocation(wt, join(wt, 'src', 'a.ts'), 1)).toBeNull();
    expect(await checkLocation(wt, '/etc/passwd', 1)).toBeNull();
  });
});

describe('readFileState', () => {
  test('ok / missing / unreadable are told apart', async () => {
    expect(await readFileState(wt, 'src/a.ts')).toEqual({ state: 'ok', hash: sha(BODY) });
    expect(await readFileState(wt, 'src/none.ts')).toEqual({ state: 'missing' });
    expect(await readFileState(wt, 'src')).toEqual({ state: 'unreadable' });
    expect(await readFileState(wt, 'link/secret.ts')).toEqual({ state: 'unreadable' });
  });

  test('a missing worktree is unreadable, not "every file deleted"', async () => {
    expect(await readFileState(join(root, 'gone'), 'src/a.ts')).toEqual({ state: 'unreadable' });
  });
});
