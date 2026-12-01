/**
 * plan-breadth-check tests — per-pattern file counting (task 1679).
 */
import { describe, expect, test } from 'bun:test';
import { findBroadPatterns, MAX_FILES_PER_PATTERN } from '../plan-breadth-check';

const many = (dir: string, n: number, ext = 'ts') =>
  Array.from({ length: n }, (_, i) => `${dir}/f${i}.${ext}`);

describe('findBroadPatterns', () => {
  test('30 files pass, 31 files are a violation', () => {
    expect(MAX_FILES_PER_PATTERN).toBe(30);
    expect(findBroadPatterns(['pkg/a/**'], many('pkg/a', 30))).toEqual([]);
    expect(findBroadPatterns(['pkg/a/**'], many('pkg/a', 31))).toEqual([
      { pattern: 'pkg/a/**', count: 31 },
    ]);
  });

  test('concrete files and a glob under a folder that does not exist pass', () => {
    const files = many('pkg/a', 40);
    expect(findBroadPatterns(['pkg/a/f1.ts', 'pkg/a/f2.ts', 'pkg/a/new-dir/*'], files)).toEqual([]);
  });

  test('a bare directory name and a trailing slash are counted like a glob', () => {
    const files = many('pkg/a', 31);
    expect(findBroadPatterns(['pkg/a'], files)).toEqual([{ pattern: 'pkg/a', count: 31 }]);
    expect(findBroadPatterns(['pkg/a/'], files)).toEqual([{ pattern: 'pkg/a/', count: 31 }]);
  });

  test('a package-relative pattern is counted under each top directory', () => {
    const files = [...many('rapitas-backend/services/workflow', 31), ...many('other', 3)];
    expect(findBroadPatterns(['services/workflow/**'], files)).toEqual([
      { pattern: 'services/workflow/**', count: 31 },
    ]);
  });

  test('braces are expanded and counted as a union', () => {
    const files = [...many('pkg/a', 20), ...many('pkg/b', 20)];
    expect(findBroadPatterns(['pkg/{a,b}/**'], files)).toEqual([
      { pattern: 'pkg/{a,b}/**', count: 40 },
    ]);
  });

  test('an absolute pattern under the work directory is made relative', () => {
    const files = many('pkg/a', 31);
    expect(findBroadPatterns(['C:\\repo\\pkg\\a\\**'], files, 'C:/repo')).toEqual([
      { pattern: 'C:\\repo\\pkg\\a\\**', count: 31 },
    ]);
  });

  test('only the broad item is reported, and the total is not summed', () => {
    const files = [...many('pkg/a', 31), ...many('pkg/b', 20), ...many('pkg/c', 20)];
    expect(findBroadPatterns(['pkg/b/**', 'pkg/a/**', 'pkg/c/**'], files)).toEqual([
      { pattern: 'pkg/a/**', count: 31 },
    ]);
  });

  test('no patterns or no files yield nothing', () => {
    expect(findBroadPatterns([], many('a', 40))).toEqual([]);
    expect(findBroadPatterns(['**'], [])).toEqual([]);
  });
});
