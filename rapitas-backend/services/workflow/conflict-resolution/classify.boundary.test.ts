/**
 * classify boundary tests — a conflict record must keep EVERY conflicted file
 * with its own type, however many there are (acceptance criterion 5). The old
 * implementation cut the list at 50 and lost the 51st path and its type.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildConflictRecord,
  classifyConflicts,
  collectConflictFacts,
  conflictRecordFrom,
  type ConflictFacts,
  type ConflictType,
} from './classify';

const both = (i: number): ConflictFacts => ({
  path: `src/both-${i}.ts`,
  upstream: 'modified',
  taskSide: 'modified',
});
const moved = (i: number): ConflictFacts => ({
  path: `src/moved-${i}.ts`,
  upstream: 'renamed',
  taskSide: 'modified',
});
const bothMany = (n: number) => Array.from({ length: n }, (_, i) => both(i));

describe('classifyConflicts keeps every conflict', () => {
  test('returns null record for zero conflicts', () => {
    expect(classifyConflicts('develop', [])).toBeNull();
  });

  test('records a single conflict with its type', () => {
    expect(classifyConflicts('develop', [moved(0)])?.files).toEqual([
      { path: 'src/moved-0.ts', type: 'moved_or_split' },
    ]);
  });

  test.each([1, 50, 51, 100])('keeps all %i conflicts (files.length equals input)', (n) => {
    const rec = classifyConflicts('develop', bothMany(n));
    expect(rec?.files).toHaveLength(n);
    expect(rec?.files.at(-1)).toEqual({ path: `src/both-${n - 1}.ts`, type: 'both_modified' });
    expect(rec && 'truncated' in rec).toBe(false);
  });

  test('keeps the 51st conflict path and type', () => {
    const rec = classifyConflicts('develop', [...bothMany(50), moved(50)]);
    expect(rec?.files[50]).toEqual({ path: 'src/moved-50.ts', type: 'moved_or_split' });
  });

  test('does not lose a moved_or_split conflict after 50 both_modified', () => {
    const rec = classifyConflicts('develop', [...bothMany(50), moved(50)]);
    expect(rec?.types).toEqual(['both_modified', 'moved_or_split']);
    expect(rec?.files.filter((x) => x.type === 'moved_or_split')).toEqual([
      { path: 'src/moved-50.ts', type: 'moved_or_split' },
    ]);
  });

  test('keeps every path and type for 100 mixed conflicts', () => {
    const input = Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? both(i) : moved(i)));
    const rec = classifyConflicts('develop', input);
    const expected: ConflictType[] = input.map((_, i) =>
      i % 2 === 0 ? 'both_modified' : 'moved_or_split',
    );
    expect(rec?.files.map((x) => x.path)).toEqual(input.map((x) => x.path));
    expect(rec?.files.map((x) => x.type)).toEqual(expected);
  });

  test('deduplicates repeated paths', () => {
    const rec = classifyConflicts('develop', [both(1), both(1), moved(2)]);
    expect(rec?.files).toEqual([
      { path: 'src/both-1.ts', type: 'both_modified' },
      { path: 'src/moved-2.ts', type: 'moved_or_split' },
    ]);
  });

  test('buildConflictRecord keeps 100 untyped paths as other', () => {
    const paths = Array.from({ length: 100 }, (_, i) => `p${i}.ts`);
    const rec = buildConflictRecord('develop', paths);
    expect(rec?.files).toHaveLength(100);
    expect(rec?.files.every((x) => x.type === 'other')).toBe(true);
  });
});

describe('conflictRecordFrom has no size cap', () => {
  const big = classifyConflicts('develop', [...bothMany(99), moved(99)])!;

  test('reads a 100-file record without a size cap', () => {
    expect(conflictRecordFrom(big)?.files).toHaveLength(100);
  });

  test('rejects a record whose 51st file has an invalid type', () => {
    const bad = {
      ...big,
      files: big.files.map((x, i) => (i === 50 ? { ...x, type: 'bogus' } : x)),
    };
    expect(conflictRecordFrom(bad)).toBeNull();
  });

  test('reads a legacy record carrying truncated without re-emitting it', () => {
    const read = conflictRecordFrom({ ...big, truncated: true });
    expect(read).not.toBeNull();
    expect(read && 'truncated' in read).toBe(false);
    expect(read?.files).toHaveLength(100);
  });
});

describe('collectConflictFacts failure keeps the count', () => {
  test('keeps unknown paths as other when git facts fail', async () => {
    const paths = Array.from({ length: 60 }, (_, i) => `f${i}.ts`);
    const facts = await collectConflictFacts({
      gitCwd: 'C:/nowhere',
      baseBranch: 'develop',
      paths,
      runGit: async () => {
        throw new Error('timeout');
      },
    });
    expect(facts).toHaveLength(60);
    const rec = classifyConflicts('develop', facts);
    expect(rec?.files).toHaveLength(60);
    expect(rec?.files.every((x) => x.type === 'other')).toBe(true);
  });
});
