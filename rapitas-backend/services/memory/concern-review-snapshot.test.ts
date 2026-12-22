/**
 * concern-review-snapshot.test
 *
 * Boundaries of the citation snapshot: which locations are read, and which
 * later file contents still count as holding the cited lines.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { captureCitationTag, matchesCitation, parseCitationTag } from './concern-review-snapshot';

const root = mkdtempSync(join(tmpdir(), 'cite-'));
const write = (path: string, content: string) => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), content);
};
write('src/a.ts', 'const a = 1;\nconst b = [a, 2];\nreturn b;\n');
write('src/exact.ts', `${'x'.repeat(2000)}\n`);
write('src/over.ts', `${'x'.repeat(2001)}\n`);
write('src/blank.ts', '\n  ,\n');
write('pkg/lib/deep.ts', 'deep();\n');
write('one/lib/twin.ts', 'twin();\n');
write('two/lib/twin.ts', 'twin();\n');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const deps = { worktreeOf: async () => root };
const capture = (location: string | null) => captureCitationTag(1, location, deps);
const tagOf = async (location: string): Promise<string> => {
  const tag = await capture(location);
  if (!tag) throw new Error(`no tag for ${location}`);
  return tag;
};

describe('captureCitationTag', () => {
  test('記録が無ければ起票する', async () => {
    expect(await capture(null)).toBeNull();
    expect(await capture('')).toBeNull();
    expect(await capture('差分の引用だけの指摘')).toBeNull();
    expect(await capture('src/a.ts')).toBeNull();
    expect(await captureCitationTag(1, 'src/a.ts:1', { worktreeOf: async () => null })).toBeNull();
  });

  test('範囲外の行は写しを作らない', async () => {
    for (const location of ['src/a.ts:0', 'src/a.ts:3-2', 'src/a.ts:4', 'src/a.ts:2-4']) {
      expect(await capture(location)).toBeNull();
    }
    expect(await capture('src/blank.ts:1-2')).toBeNull();
    expect(await capture('src/over.ts:1')).toBeNull();
  });

  test('上限ちょうどの引用は写しを作る', async () => {
    expect(await capture('src/a.ts:3')).toEndWith(':src/a.ts');
    expect(parseCitationTag(await tagOf('src/exact.ts:1'))?.length).toBe(2000);
  });

  test('読めないパスは写しを作らない', async () => {
    for (const location of [
      `${root.replace(/\\/g, '/')}/src/a.ts:1`,
      'C:\\repo\\src\\a.ts:1',
      '../src/a.ts:1',
      '/src/a.ts:1',
      'lib/twin.ts:1',
      'src/none.ts:1',
    ]) {
      expect(await capture(location)).toBeNull();
    }
    expect(await capture('src\\a.ts:1')).toEndWith(':src/a.ts');
    expect(await capture('lib/deep.ts:1（指摘）')).toEndWith(':pkg/lib/deep.ts');
  });

  test('作業ツリーの特定が失敗しても例外を投げない', async () => {
    const worktreeOf = async () => {
      throw new Error('db down');
    };
    expect(await captureCitationTag(1, 'src/a.ts:1', { worktreeOf })).toBeNull();
  });
});

describe('matchesCitation', () => {
  test('整形だけの変化は解消にしない', async () => {
    const tag = await tagOf('src/a.ts:2');
    expect(matchesCitation(tag, '  const b = [\r\n    a,\r\n    2,\r\n  ];\r\n')).toBe(true);
  });

  test('行がずれても内容があれば起票する', async () => {
    const tag = await tagOf('src/a.ts:2');
    expect(matchesCitation(tag, '// added\n// added\nconst b = [a, 2];\n')).toBe(true);
    expect(matchesCitation(tag, 'const b = [a, 3];\n')).toBe(false);
    expect(matchesCitation(tag, '')).toBe(false);
  });

  test('全角半角と大小の違いは別の内容', async () => {
    const tag = await tagOf('src/a.ts:1');
    expect(matchesCitation(tag, 'const A = 1;')).toBe(false);
    expect(matchesCitation(tag, 'const a = １;')).toBe(false);
  });

  test('判定できない入力は null', async () => {
    const tag = await tagOf('src/a.ts:1');
    expect(matchesCitation('cite:broken', 'x')).toBeNull();
    expect(matchesCitation(tag, 'x'.repeat(200_001))).toBeNull();
  });
});
