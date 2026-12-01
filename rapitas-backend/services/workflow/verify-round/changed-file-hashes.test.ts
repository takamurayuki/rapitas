/**
 * changed-file-hashes.test
 *
 * Task 1583 F4: the verifier round's per-file hashes must never turn a failed
 * fetch into "nothing changed". Every failure — the strict diff, an
 * unreadable hash, too many files — throws, so the caller records `null`
 * (unknown) and does not narrow the next round.
 */
import { describe, expect, test } from 'bun:test';
import {
  MAX_HASHED_FILES,
  computeChangedFileHashes,
  type ChangedFileHashDeps,
} from './changed-file-hashes';

type Rec = { filename: string; status: string; additions: number; deletions: number };
const rec = (filename: string, status = 'modified'): Rec => ({
  filename,
  status,
  additions: 1,
  deletions: 0,
});

function deps(records: Rec[], over: Partial<ChangedFileHashDeps> = {}) {
  const calls: { getDiff: unknown[][]; hash: string[] } = { getDiff: [], hash: [] };
  const d: ChangedFileHashDeps = {
    getDiff: async (...args: unknown[]) => {
      calls.getDiff.push(args);
      return records;
    },
    hashObject: async (path) => {
      calls.hash.push(path);
      return `h-${path}`;
    },
    ...over,
  };
  return { d, calls };
}

describe('computeChangedFileHashes', () => {
  test('calls getDiff in strict mode with the worktree and base branch', async () => {
    const { d, calls } = deps([rec('a.ts')]);
    await computeChangedFileHashes('/wt', 'develop', d);
    expect(calls.getDiff).toHaveLength(1);
    expect(calls.getDiff[0]![0]).toBe('/wt');
    expect(calls.getDiff[0]![2]).toBe('develop');
    expect(calls.getDiff[0]![3]).toEqual({ strict: true });
  });

  test('success: path → hash, deleted files are `deleted` and not hashed', async () => {
    const { d, calls } = deps([rec('a.ts'), rec('gone.ts', 'deleted'), rec('old.ts', 'removed')]);
    expect(await computeChangedFileHashes('/wt', null, d)).toEqual({
      'a.ts': 'h-a.ts',
      'gone.ts': 'deleted',
      'old.ts': 'deleted',
    });
    expect(calls.hash).toEqual(['a.ts']);
  });

  test('no changed files is a real empty result', async () => {
    const { d } = deps([]);
    expect(await computeChangedFileHashes('/wt', null, d)).toEqual({});
  });

  test('a strict getDiff failure is passed on, not turned into {}', async () => {
    const { d } = deps([], {
      getDiff: async () => {
        throw new Error('getDiff(strict): not a git repository');
      },
    });
    await expect(computeChangedFileHashes('/wt', null, d)).rejects.toThrow(/getDiff\(strict\)/);
  });

  test.each([
    ['throws', async () => Promise.reject(new Error('git'))],
    ['returns an empty string', async () => '  '],
  ] as const)('a hash that %s → throws (no "unreadable" placeholder)', async (_l, hashObject) => {
    const { d } = deps([rec('a.ts'), rec('b.ts')], { hashObject });
    await expect(computeChangedFileHashes('/wt', null, d)).rejects.toThrow(
      /changed-file-hashes: unreadable/,
    );
  });

  test('exactly the limit is hashed; one more throws instead of dropping files', async () => {
    const at = Array.from({ length: MAX_HASHED_FILES }, (_, i) => rec(`f${i}.ts`));
    expect(Object.keys(await computeChangedFileHashes('/wt', null, deps(at).d))).toHaveLength(
      MAX_HASHED_FILES,
    );
    const over = [...at, rec('extra.ts')];
    await expect(computeChangedFileHashes('/wt', null, deps(over).d)).rejects.toThrow(
      /too many files \(301\)/,
    );
  });
});
