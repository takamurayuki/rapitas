/**
 * summary-handler.test
 *
 * Status contract of GET /workflow/tasks/:taskId/implementation.
 */
import { describe, expect, mock, test } from 'bun:test';
import { handleImplementationSummary } from './summary-handler';
import {
  buildImplementationSummary,
  type SummaryDeps,
} from '../../../../services/workflow/implementation-summary/build-summary';
import {
  readConflictWork,
  type ConflictIo,
} from '../../../../services/workflow/implementation-summary/conflict-source';

const call = async (taskId: string, deps: Record<string, unknown> = {}) => {
  const set: { status?: number | string } = {};
  const body = await handleImplementationSummary({ params: { taskId }, set }, {
    taskExists: async () => true,
    summarize: async () => ({ taskId: 5, branch: 'b' }),
    ...deps,
  } as never);
  return { status: set.status, body };
};

describe('handleImplementationSummary', () => {
  test('returns the summary with success', async () => {
    expect(await call('5')).toEqual({
      status: undefined,
      body: { success: true, taskId: 5, branch: 'b' },
    });
  });

  test('refuses a malformed id before touching the database', async () => {
    const taskExists = mock(async () => true);
    for (const id of ['5abc', '0', '-1', '5e2']) {
      expect((await call(id, { taskExists })).status).toBe(400);
    }
    expect(taskExists).not.toHaveBeenCalled();
  });

  test('answers 404 for a missing task and 500 without leaking the error', async () => {
    expect((await call('5', { taskExists: async () => false })).status).toBe(404);

    const failed = await call('5', {
      summarize: () => Promise.reject(new Error('C:\\secret\\path')),
    });
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toContain('secret');
  });
});

describe('handleImplementationSummary for a conflict-resolution task', () => {
  const url = 'https://github.com/o/r/pull/1892';
  const pr = { number: 1892, url, state: 'open', headBranch: 'bugfix/other', repo: 'o/r' };
  const runs = {
    ran: true,
    windows: [{ start: new Date('2026-12-03T11:00:00Z'), end: new Date('2026-12-03T11:20:00Z') }],
  };
  const io: ConflictIo = {
    conflictPrNumber: async () => 1892,
    findPullRequest: async () => pr,
    readCommits: async () => [
      { sha: 'res1', subject: 'resolve', committedAt: '2026-12-03T11:08:00Z', isMerge: true },
    ],
    workingDirectory: async () => '/repo',
    hasCommit: async () => true,
    readFiles: async () => [
      { path: 'src/resolved.ts', status: 'modified', additions: 3, deletions: 4 },
    ],
  };

  // The task's own branch is unchanged, as in task 1733.
  const summarizeWith =
    (over: Partial<ConflictIo> = {}) =>
    (taskId: number) => {
      const deps: SummaryDeps = {
        findWorktree: async () => ({ worktreePath: '/wt', branchName: 'feature/own' }),
        isWorktreeRoot: async () => true,
        preferredBaseBranch: async () => 'develop',
        readWorktree: async () => ({ files: [], commits: [], branch: 'feature/own', head: 'h' }),
        readPlan: async () => null,
        findPullRequest: async () => pr,
        readPrFiles: async () => [],
        readPrCommits: async () => [],
        readCiStatus: async () => 'pass',
        latestJob: async () => null,
        recordedCommits: async () => [],
        implementerRuns: async () => runs,
        conflictWork: (id, r, onPartial) => readConflictWork(id, r, { ...io, ...over }, onPartial),
      };
      return buildImplementationSummary(taskId, deps);
    };

  test('answers with the resolving commit and the files it resolved', async () => {
    const { body } = await call('1733', { summarize: summarizeWith() });

    expect(body).toMatchObject({
      success: true,
      implementerRan: true,
      files: { items: [] },
      conflict: {
        prNumber: 1892,
        pullRequest: { number: 1892, url },
        status: 'found',
        commits: [{ sha: 'res1', subject: 'resolve' }],
        files: [{ path: 'src/resolved.ts', additions: 3, deletions: 4 }],
        filesError: null,
      },
    });
  });

  test('answers unreadable with the PR URL when gh fails', async () => {
    const { body } = await call('1733', {
      summarize: summarizeWith({ readCommits: () => Promise.reject(new Error('gh')) }),
    });

    expect(body).toMatchObject({
      success: true,
      conflict: { status: 'unreadable', pullRequest: { url }, commits: [], files: [] },
    });
  });
});
