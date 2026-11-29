/**
 * redact-paths.test
 *
 * Test output quotes paths in several shapes; none of them may leave the
 * server as an absolute path, while URLs and API routes stay readable.
 */
import { describe, expect, test } from 'bun:test';
import { redactPaths } from './redact-paths';

const roots = {
  worktreePaths: ['C:\\Users\\Taro Yamada\\repo\\.worktrees\\task-1'],
  homeDirs: ['C:\\Users\\Taro Yamada'],
  tmpDirs: ['C:\\Users\\Taro Yamada\\AppData\\Local\\Temp'],
};
const redact = (text: string) => redactPaths(text, roots);

describe('redactPaths', () => {
  test('turns every spelling of the worktree into a relative path', () => {
    const spellings = [
      'C:\\Users\\Taro Yamada\\repo\\.worktrees\\task-1\\src\\a.ts',
      'C:/Users/Taro Yamada/repo/.worktrees/task-1/src/a.ts',
      'C:\\\\Users\\\\Taro Yamada\\\\repo\\\\.worktrees\\\\task-1\\\\src\\\\a.ts',
      '/c/Users/Taro Yamada/repo/.worktrees/task-1/src/a.ts',
      'c:\\users\\taro yamada\\REPO\\.worktrees\\task-1\\src\\a.ts',
      'file:///C:/Users/Taro Yamada/repo/.worktrees/task-1/src/a.ts',
    ];
    for (const spelling of spellings) {
      expect(redact(`at ${spelling}:3:1`).replace(/\\+/g, '/')).toBe('at src/a.ts:3:1');
    }
    expect(redact('cwd C:/Users/Taro Yamada/repo/.worktrees/task-1')).toBe('cwd .');
    expect(redactPaths('/home/u/wt/x.ts', { worktreePaths: ['/home/u/wt'] })).toBe('x.ts');
  });

  test('keeps only the last name of paths outside the worktree', () => {
    const samples = [
      'C:\\Users\\Taro Yamada\\other\\secret.txt',
      'C:\\Users\\Taro Yamada\\AppData\\Local\\Temp\\run-1\\out.log',
      'C:\\Program Files\\GitHub CLI\\gh.exe',
      'C:\\Users\\Taro Yamada\\repo\\.worktrees\\task-12\\sibling.ts',
      '\\\\server\\share\\dir\\file.txt',
      'file:///D:/data/x.json',
      '/c/Projects/other/y.ts',
      '/home/someone/z.ts',
      '/Users/someone/z.ts',
      '/tmp/abc/z.ts',
      '/var/log/z.log',
      '/opt/tool/z',
      '/usr/bin/bash',
      '"D:\\\\work\\\\x.ts"',
    ];
    for (const sample of samples) {
      const out = redact(`error in ${sample} end`);
      expect(out).toContain('<外部パス>/');
      expect(out).not.toMatch(/[A-Za-z]:[\\/]|Taro|Yamada|someone|server|\/c\/|\/usr\//);
      expect(out.endsWith(' end') || out.endsWith('" end')).toBe(true);
    }
    expect(redact('at C:\\Users\\Taro Yamada')).toBe('at <外部パス>/~');
  });

  test('leaves URLs, API routes and relative paths alone', () => {
    const text =
      'GET https://example.com/var/a and http://localhost:3000/tmp/b and /workflow/tasks/1 src/a/b.ts';
    expect(redact(text)).toBe(text);
  });

  test('handles empty text and no known roots', () => {
    expect(redactPaths('', {})).toBe('');
    expect(redactPaths('plain', {})).toBe('plain');
  });
});
