/**
 * conflict-source.test
 *
 * Which PR commits count as the resolution, and how each failure is reported.
 * gh, git and the database are injected.
 */
import { describe, expect, mock, test } from 'bun:test';
import { readConflictWork, type ConflictIo, type ConflictView } from './conflict-source';
import type { ImplementerRuns } from './implementer-run';

const at = (time: string) => new Date(`2026-12-03T${time}Z`);
const pr = {
  number: 1892,
  url: 'https://github.com/o/r/pull/1892',
  state: 'open',
  headBranch: 'bugfix/other',
  repo: 'o/r',
};
const runs: ImplementerRuns = {
  ran: true,
  windows: [
    { start: at('11:00:00'), end: at('11:10:00') },
    { start: at('13:00:00'), end: at('13:10:00') },
  ],
};
const commit = (sha: string, time: string, isMerge = true) => ({
  sha,
  subject: `commit ${sha}`,
  committedAt: `2026-12-03T${time}Z`,
  isMerge,
});
const file = (path: string, over = {}) => ({
  path,
  status: 'modified' as const,
  additions: 2,
  deletions: 1,
  ...over,
});

function io(over: Partial<ConflictIo> = {}): ConflictIo {
  return {
    conflictPrNumber: async () => 1892,
    findPullRequest: async () => pr,
    readCommits: async () => [commit('aaa', '11:05:00')],
    workingDirectory: async () => '/repo',
    hasCommit: async () => true,
    readFiles: async () => [file('a.ts')],
    ...over,
  };
}

const read = (over: Partial<ConflictIo> = {}, r: ImplementerRuns | null = runs) =>
  readConflictWork(1733, r, io(over));

describe('readConflictWork', () => {
  test('is null for a task that does not resolve a conflict', async () => {
    const findPullRequest = mock(async () => pr);
    expect(await read({ conflictPrNumber: async () => null, findPullRequest })).toBeNull();
    expect(findPullRequest).not.toHaveBeenCalled();
  });

  test('returns the commits made during the run and the files they resolved', async () => {
    expect(await read()).toEqual({
      prNumber: 1892,
      pullRequest: { number: 1892, url: pr.url },
      status: 'found',
      commits: [commit('aaa', '11:05:00')],
      files: [file('a.ts')],
      filesError: null,
    });
  });

  test('includes both window edges and the union of every run, nothing outside', async () => {
    const result = await read({
      readCommits: async () => [
        commit('before', '10:59:59'),
        commit('start', '11:00:00'),
        commit('end', '11:10:00'),
        commit('between', '12:00:00'),
        commit('late', '11:10:00.001'),
        commit('second', '13:05:00'),
      ],
    });
    expect(result?.commits.map((c) => c.sha)).toEqual(['start', 'end', 'second']);
  });

  test('merges the files of several commits without repeating a path', async () => {
    const byCommit: Record<string, ReturnType<typeof file>[]> = {
      one: [file('a.ts', { status: 'added' }), file('b.png')],
      two: [file('a.ts'), file('b.png', { additions: null, deletions: null })],
    };
    const readFiles = mock(async (_cwd: string, sha: string, _merge: boolean) => byCommit[sha]!);
    const result = await read({
      readCommits: async () => [commit('one', '11:01:00'), commit('two', '11:02:00', false)],
      readFiles,
    });
    expect(result?.files).toEqual([
      { path: 'a.ts', status: 'added', additions: 4, deletions: 2 },
      { path: 'b.png', status: 'modified', additions: null, deletions: null },
    ]);
    expect(readFiles.mock.calls.map((c) => c[2])).toEqual([true, false]);
  });

  test('no commit in the window is not_found, never "nothing resolved"', async () => {
    const result = await read({ readCommits: async () => [commit('old', '09:00:00')] });
    expect(result).toMatchObject({ status: 'not_found', commits: [], files: [] });
    expect(result?.pullRequest?.url).toBe(pr.url);

    const readCommits = mock(async () => []);
    expect((await read({ readCommits }, { ran: false, windows: [] }))?.status).toBe('not_found');
    expect(readCommits).not.toHaveBeenCalled();
  });

  test('a failed gh read or unknown runs is unreadable and keeps the PR link', async () => {
    const failed = await read({ readCommits: () => Promise.reject(new Error('gh')) });
    expect(failed).toMatchObject({ status: 'unreadable', pullRequest: { url: pr.url } });
    expect((await read({}, null))?.status).toBe('unreadable');
    expect((await read({}, { ran: null, windows: [] }))?.status).toBe('unreadable');
  });

  test('without a PR row only the number is known', async () => {
    for (const findPullRequest of [async () => null, () => Promise.reject(new Error('db'))]) {
      expect(await read({ findPullRequest })).toMatchObject({
        prNumber: 1892,
        pullRequest: null,
        status: 'unreadable',
      });
    }
  });

  test('a missing object keeps the commits and reports why there are no files', async () => {
    const result = await read({
      readCommits: async () => [commit('here', '11:01:00'), commit('gone', '11:02:00')],
      hasCommit: async (_cwd, sha) => sha === 'here',
    });
    expect(result).toMatchObject({ status: 'found', files: [], filesError: 'objects_missing' });
    expect(result?.commits).toHaveLength(2);
  });

  test('a failed git read or an unknown directory is remerge_failed', async () => {
    const broken = await read({ readFiles: () => Promise.reject(new Error('git')) });
    expect(broken).toMatchObject({ status: 'found', files: [], filesError: 'remerge_failed' });
    expect((await read({ workingDirectory: async () => null }))?.filesError).toBe('remerge_failed');
  });

  test('reports an unreadable fallback before the slow reads', async () => {
    const seen: ConflictView[] = [];
    void readConflictWork(
      1733,
      runs,
      io({ readCommits: () => new Promise<never>(() => {}) }),
      (view) => seen.push(view),
    );
    await Bun.sleep(10);
    expect(seen.at(-1)).toMatchObject({ status: 'unreadable', pullRequest: { url: pr.url } });
  });
});
