/**
 * build-summary.test
 *
 * Which source the summary is read from, and how a failing source is reported.
 * Every dependency is injected.
 */
import { describe, expect, mock, test } from 'bun:test';
import { buildImplementationSummary, type SummaryDeps } from './build-summary';
import { BaseNotFoundError } from './worktree-changes';

const file = (path: string) => ({ path, status: 'modified' as const, additions: 1, deletions: 0 });

const pr = {
  number: 7,
  url: 'https://github.com/o/r/pull/7',
  state: 'open',
  headBranch: 'feature/from-pr',
  repo: 'o/r',
};

const conflict = {
  prNumber: 7,
  pullRequest: { number: 7, url: pr.url },
  status: 'unreadable' as const,
  commits: [{ sha: 'm', subject: 'merge /home/u/wt/a.ts', committedAt: '', isMerge: true }],
  files: [],
  filesError: null,
};

function deps(over: Partial<SummaryDeps> = {}): SummaryDeps {
  return {
    findWorktree: async () => ({ worktreePath: '/home/u/wt', branchName: 'feature/session' }),
    isWorktreeRoot: async () => true,
    preferredBaseBranch: async () => 'develop',
    readWorktree: async () => ({
      files: [file('a.ts')],
      commits: [{ sha: 'aaa', subject: 'fix /home/u/wt/a.ts' }],
      branch: 'feature/live',
      head: 'aaa',
    }),
    readPlan: async () => '## 変更予定ファイル\n- `b.ts`\n',
    findPullRequest: async () => pr,
    readPrFiles: async () => [file('from-pr.ts')],
    readPrCommits: async () => [{ sha: 'ppp', subject: 'pr commit' }],
    readCiStatus: async () => 'pass' as const,
    latestJob: async () => null,
    recordedCommits: async () => [],
    implementerRuns: async () => ({ ran: false, windows: [] }),
    conflictWork: async () => null,
    hashContent: async () => ({ 'a.ts': 'h1' }),
    ...over,
  };
}

describe('buildImplementationSummary', () => {
  test('取得元の解決からPRへの切替まで同じ時間予算を使う', async () => {
    const readPrFiles = mock(() => new Promise<never>(() => {}));
    const started = performance.now();
    const result = await buildImplementationSummary(
      1,
      deps({
        sectionTimeoutMs: 1000,
        findWorktree: async () => {
          await Bun.sleep(450);
          return { worktreePath: '/home/u/wt', branchName: 'feature/session' };
        },
        readWorktree: async () => {
          await Bun.sleep(450);
          throw new Error('git failed');
        },
        readPrFiles,
      }),
    );
    expect(performance.now() - started).toBeLessThan(1250);
    expect(readPrFiles).toHaveBeenCalledTimes(1);
    expect(result.files.error).toBe('pull_request_failed');
    expect(result.plan.status).toBe('unknown');
    expect(result.pullRequest?.ciStatus).toBe('pass');
  });

  test('PRの解決を含めてCIの時間予算を守り他区分の成功を残す', async () => {
    const started = performance.now();
    const result = await buildImplementationSummary(
      1,
      deps({
        sectionTimeoutMs: 1000,
        findPullRequest: async () => {
          await Bun.sleep(450);
          return pr;
        },
        readCiStatus: () => new Promise<never>(() => {}),
      }),
    );
    expect(performance.now() - started).toBeLessThan(1250);
    expect(result.pullRequest).toMatchObject({ number: 7, ciStatus: 'unknown' });
    expect(result.files.source).toBe('worktree');
  });

  test('reads the worktree and includes plan, commits, branch, PR number and CI', async () => {
    const result = await buildImplementationSummary(1, deps());

    expect(result.files).toEqual({ source: 'worktree', items: [file('a.ts')], error: null });
    expect(result.plan).toEqual({ status: 'ok', untouched: ['b.ts'], unplanned: ['a.ts'] });
    expect(result.commits).toEqual({
      source: 'worktree',
      items: [{ sha: 'aaa', subject: 'fix a.ts' }],
      error: null,
    });
    expect(result.branch).toBe('feature/live');
    expect(result.pullRequest).toEqual({
      number: 7,
      url: pr.url,
      state: 'open',
      ciStatus: 'pass',
    });
    expect(JSON.stringify(result)).not.toContain('/home/u');
  });

  test('uses the PR files and commits when there is no worktree', async () => {
    const result = await buildImplementationSummary(1, deps({ findWorktree: async () => null }));

    expect(result.files).toEqual({
      source: 'pull_request',
      items: [file('from-pr.ts')],
      error: null,
    });
    expect(result.commits.source).toBe('pull_request');
    expect(result.commits.items).toEqual([{ sha: 'ppp', subject: 'pr commit' }]);
    expect(result.branch).toBe('feature/from-pr');
  });

  test('never reads a deleted worktree, and drops a read that outlived it', async () => {
    const read = mock(deps().readWorktree);
    const gone = await buildImplementationSummary(
      1,
      deps({ isWorktreeRoot: async () => false, readWorktree: read }),
    );
    expect(gone.files.source).toBe('pull_request');
    expect(read).not.toHaveBeenCalled();

    const answers = [true, false];
    const removed = await buildImplementationSummary(
      1,
      deps({ isWorktreeRoot: async () => answers.shift() ?? false }),
    );
    expect(removed.files.items).toEqual([file('from-pr.ts')]);
  });

  test('keeps the git failure visible when it falls back, and when it cannot', async () => {
    const readWorktree = () => Promise.reject(new Error('git timeout'));
    const fallback = await buildImplementationSummary(1, deps({ readWorktree }));
    expect(fallback.files).toMatchObject({ source: 'pull_request', error: 'worktree_failed' });

    const nothing = await buildImplementationSummary(
      1,
      deps({ readWorktree, findPullRequest: async () => null }),
    );
    expect(nothing.files).toEqual({ source: 'none', items: [], error: 'worktree_failed' });
    expect(nothing.plan.status).toBe('unknown');

    const noBase = await buildImplementationSummary(
      1,
      deps({
        readWorktree: () => Promise.reject(new BaseNotFoundError()),
        findPullRequest: async () => null,
      }),
    );
    expect(noBase.files.error).toBe('base_not_found');
  });

  test('reports a failed or hanging PR read as an error, not as no change', async () => {
    const failed = await buildImplementationSummary(
      1,
      deps({
        findWorktree: async () => null,
        readPrFiles: () => Promise.reject(new Error('gh')),
        readPrCommits: () => new Promise<never>(() => {}),
        sectionTimeoutMs: 30,
      }),
    );

    expect(failed.files.error).not.toBeNull();
    expect(failed.plan.status).toBe('unknown');
    expect(failed.pullRequest?.number).toBe(7);
  });

  test('without worktree or PR, falls back to recorded commits', async () => {
    const result = await buildImplementationSummary(
      1,
      deps({
        findWorktree: async () => null,
        findPullRequest: async () => null,
        recordedCommits: async () => [{ sha: 'rec', subject: 'recorded' }],
      }),
    );

    expect(result.files).toEqual({ source: 'none', items: [], error: null });
    expect(result.commits).toMatchObject({ source: 'record' });
    expect(result.pullRequest).toBeNull();
    expect(result.verification).toBeNull();
  });

  test('one failing section does not fail the others', async () => {
    const result = await buildImplementationSummary(
      1,
      deps({
        latestJob: () => Promise.reject(new Error('db')),
        findPullRequest: () => Promise.reject(new Error('db')),
        readPlan: () => Promise.reject(new Error('db')),
      }),
    );

    expect(result.files.source).toBe('worktree');
    expect(result.pullRequest).toBeNull();
    expect(result.verification).toBeNull();
    expect(result.plan.status).toBe('unknown');
  });

  test('marks the self-verification stale against the live HEAD', async () => {
    const result = await buildImplementationSummary(
      1,
      deps({
        latestJob: async () => ({
          runId: 'r',
          taskId: 1,
          status: 'completed',
          startedAt: '2026-01-01T00:00:00.000Z',
          revision: 'older',
          checks: [],
        }),
      }),
    );

    expect(result.verification?.stale).toBe(true);
  });

  const recordedJob = async () => ({
    runId: 'r',
    taskId: 1,
    status: 'completed' as const,
    startedAt: '2026-01-01T00:00:00.000Z',
    revision: 'older',
    contentSnapshot: { 'a.ts': 'h1' },
    checks: [],
  });

  test('judges a recorded job by the current content, not by HEAD', async () => {
    const hashContent = mock(async () => ({ 'a.ts': 'h1' }));
    const result = await buildImplementationSummary(
      1,
      deps({ latestJob: recordedJob, hashContent }),
    );

    expect(hashContent).toHaveBeenCalledWith('/home/u/wt', ['a.ts']);
    expect(result.verification?.stale).toBe(false);
  });

  test('freshness is unknown when the content cannot be read or the worktree went away', async () => {
    const failed = await buildImplementationSummary(
      1,
      deps({ latestJob: recordedJob, hashContent: () => Promise.reject(new Error('git')) }),
    );
    expect(failed.verification?.stale).toBeNull();
    expect(failed.files.source).toBe('worktree');

    const answers = [true, true, false];
    const removed = await buildImplementationSummary(
      1,
      deps({ latestJob: recordedJob, isWorktreeRoot: async () => answers.shift() ?? false }),
    );
    expect(removed.files.source).toBe('worktree');
    expect(removed.verification?.stale).toBeNull();

    const hashContent = mock(async () => ({}));
    const noWorktree = await buildImplementationSummary(
      1,
      deps({ latestJob: recordedJob, findWorktree: async () => null, hashContent }),
    );
    expect(noWorktree.verification?.stale).toBeNull();
    expect(hashContent).not.toHaveBeenCalled();
  });

  test('a hanging content read stays within the section deadline', async () => {
    const result = await buildImplementationSummary(
      1,
      deps({
        sectionTimeoutMs: 100,
        latestJob: recordedJob,
        hashContent: () => new Promise<never>(() => {}),
      }),
    );

    expect(result.verification?.stale).toBeNull();
  });

  test('a normal task has no conflict section and keeps its own files', async () => {
    const result = await buildImplementationSummary(
      1,
      deps({ implementerRuns: async () => ({ ran: true, windows: [] }) }),
    );

    expect(result.implementerRan).toBe(true);
    expect(result.conflict).toBeNull();
    expect(result.files.items).toEqual([file('a.ts')]);
  });

  test('passes the runs to the conflict read and redacts its commit subjects', async () => {
    const runs = { ran: true, windows: [] };
    const conflictWork = mock(async () => ({ ...conflict, status: 'found' as const }));
    const result = await buildImplementationSummary(
      1,
      deps({ implementerRuns: async () => runs, conflictWork }),
    );

    expect(conflictWork).toHaveBeenCalledWith(1, runs, expect.any(Function));
    expect(result.conflict?.commits[0]?.subject).toBe('merge a.ts');
    expect(result.files.items).toEqual([file('a.ts')]);
  });

  test('unreadable runs are unknown, and the rest of the summary survives', async () => {
    const conflictWork = mock(async () => null);
    const result = await buildImplementationSummary(
      1,
      deps({ implementerRuns: () => Promise.reject(new Error('db')), conflictWork }),
    );

    expect(result.implementerRan).toBeNull();
    expect(conflictWork).toHaveBeenCalledWith(1, null, expect.any(Function));
    expect(result.files.source).toBe('worktree');
  });

  test('a conflict read that hangs or fails answers with its last partial view', async () => {
    for (const end of [() => new Promise<never>(() => {}), () => Promise.reject(new Error('x'))]) {
      const result = await buildImplementationSummary(
        1,
        deps({
          sectionTimeoutMs: 100,
          conflictWork: (_id, _runs, onPartial) => {
            onPartial(conflict);
            return end();
          },
        }),
      );
      expect(result.conflict).toMatchObject({ status: 'unreadable', prNumber: 7 });
    }
    // Not even classified: no conflict section rather than a guessed one.
    const unclassified = await buildImplementationSummary(
      1,
      deps({ conflictWork: () => Promise.reject(new Error('db')) }),
    );
    expect(unclassified.conflict).toBeNull();
  });
});
