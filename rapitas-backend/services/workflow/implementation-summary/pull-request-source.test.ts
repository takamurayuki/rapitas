/**
 * pull-request-source.test
 *
 * The gh call is injected: what matters is that no changed file is lost to
 * pagination and that a failing or hanging gh is reported, not hidden.
 */
import { describe, expect, mock, test } from 'bun:test';
import {
  findTaskPullRequest,
  readPullRequestCommits,
  readPullRequestFiles,
  readPullRequestCiStatus,
  type PullRequestRef,
} from './pull-request-source';

const pr: PullRequestRef = {
  number: 7,
  url: 'https://github.com/o/r/pull/7',
  state: 'merged',
  headBranch: 'feature/t1-x',
  repo: 'o/r',
};

const row = {
  prNumber: 7,
  url: pr.url,
  state: 'merged',
  headBranch: pr.headBranch,
  integration: { ownerName: 'O', repositoryName: 'R' },
};

describe('findTaskPullRequest', () => {
  test('finds the linked PR whatever its state', async () => {
    const findFirst = mock(() => Promise.resolve(row));
    const db = { gitHubPullRequest: { findFirst }, task: { findUnique: mock() } };

    expect(await findTaskPullRequest(1, db as never)).toEqual(pr);
    expect(findFirst.mock.calls[0]).toMatchObject([{ where: { linkedTaskId: 1 } }]);
  });

  test('falls back to githubPrId scoped by the integration, and fails closed without one', async () => {
    const findFirst = mock((args: { where: { linkedTaskId?: number } }) =>
      Promise.resolve(args.where.linkedTaskId ? null : row),
    );
    const db = {
      gitHubPullRequest: { findFirst },
      task: { findUnique: mock(() => Promise.resolve({ githubPrId: 7 })) },
    };

    expect(await findTaskPullRequest(1, db as never, async () => 3)).toEqual(pr);
    expect(findFirst.mock.calls[1]).toMatchObject([{ where: { integrationId: 3, prNumber: 7 } }]);
    expect(await findTaskPullRequest(1, db as never, async () => null)).toBeNull();
  });
});

describe('readPullRequestFiles', () => {
  test('paginates and returns all 31 files', async () => {
    const lines = Array.from({ length: 31 }, (_, i) =>
      JSON.stringify({ filename: `f${i}.ts`, status: 'modified', additions: i, deletions: 1 }),
    );
    lines[30] = JSON.stringify({ filename: 'gone.ts', status: 'removed', deletions: 4 });
    const gh = mock((_args: string[]) => Promise.resolve(`${lines.join('\n')}\n`));

    const files = await readPullRequestFiles(pr, gh);

    expect(files).toHaveLength(31);
    expect(files[2]).toEqual({ path: 'f2.ts', status: 'modified', additions: 2, deletions: 1 });
    expect(files[30]).toMatchObject({ path: 'gone.ts', status: 'deleted', additions: null });
    expect(gh.mock.calls[0][0]).toContain('--paginate');
    expect(gh.mock.calls[0][0]).toContain('repos/o/r/pulls/7/files?per_page=100');
  });

  test('rejects when gh fails or the repository is unknown', async () => {
    const failing = () => Promise.reject(new Error('gh down'));
    await expect(readPullRequestFiles(pr, failing)).rejects.toThrow('gh down');
    await expect(readPullRequestFiles({ ...pr, repo: null }, failing)).rejects.toThrow(
      'repository',
    );
  });

  test('returns an empty list for a PR with no files', async () => {
    expect(await readPullRequestFiles(pr, async () => '')).toEqual([]);
  });
});

describe('readPullRequestCommits', () => {
  test('reads sha and subject from gh pr view', async () => {
    const gh = mock((_args: string[]) =>
      Promise.resolve(JSON.stringify({ oid: 'abc', messageHeadline: 'feat: x' })),
    );

    expect(await readPullRequestCommits(pr, gh)).toEqual([{ sha: 'abc', subject: 'feat: x' }]);
    expect(gh.mock.calls[0][0].slice(0, 3)).toEqual(['pr', 'view', '7']);
  });
});

describe('readPullRequestCiStatus', () => {
  const deps = {
    workingDirectory: async () => '/repo',
    blocking: () => new Set(['build']),
    readChecks: async () => [{ name: 'build', bucket: 'pass' }],
  };

  test('judges the blocking checks like the CI badge', async () => {
    expect(await readPullRequestCiStatus(1, 7, deps)).toBe('pass');
    expect(await readPullRequestCiStatus(1, 7, { ...deps, readChecks: async () => [] })).toBe(
      'no_checks',
    );
    expect(await readPullRequestCiStatus(1, 7, { ...deps, blocking: () => null })).toBe('unknown');
    expect(
      await readPullRequestCiStatus(1, 7, { ...deps, workingDirectory: async () => null }),
    ).toBe('unknown');
  });

  test('a PR of another repository is judged by its own required checks', async () => {
    const foreign = {
      ...deps,
      readChecks: async () => [
        { name: 'verify', bucket: 'pass' },
        { name: 'mobile', bucket: 'pass' },
      ],
      readRequired: async () => ['verify'],
    };
    expect(await readPullRequestCiStatus(1, 7, foreign)).toBe('pass');
    const red = { ...foreign, readChecks: async () => [{ name: 'verify', bucket: 'fail' }] };
    expect(await readPullRequestCiStatus(1, 7, red)).toBe('fail');
  });

  test('answers unknown when the checks hang or fail', async () => {
    const hang = { ...deps, readChecks: () => new Promise<never>(() => {}) };
    expect(await readPullRequestCiStatus(1, 7, hang, 20)).toBe('unknown');
    const broken = { ...deps, readChecks: () => Promise.reject(new Error('x')) };
    expect(await readPullRequestCiStatus(1, 7, broken)).toBe('unknown');
  });
});
