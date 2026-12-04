/**
 * auto-merge-task-guard.approval.test
 *
 * Task 1742: the case table for "may this PR merge?" once a person can approve
 * a protected-path PR in the app. The approval rows come from a fake DB and go
 * through the production matching; GitHub is injected, never called.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

let approvalRows: Array<{ resultJson: string | null }> = [];
let approvalUnreadable = false;
const approvalReads = mock(async (_args: unknown) => {
  if (approvalUnreadable) throw new Error('db unavailable');
  return approvalRows;
});

mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findUnique: async () => ({ status: 'in-progress', themeId: 1, autoRunExcluded: false }),
    },
    themeAutoRun: { findFirst: async () => ({ enabled: true, status: 'running' }) },
    agentExecution: { findFirst: async () => ({ id: 1, status: 'completed' }) },
    workflowTransition: { findFirst: async () => null },
    assistantAction: { findMany: approvalReads },
  },
}));

const { checkPreMergeDecision } = await import('./auto-merge-task-guard');

const PROTECTED = 'rapitas-backend/services/agents/verification/x.ts';
const target = { taskId: 1, prNumber: 9, repository: 'owner/repo', cwd: '/wt' };
type Review = { author: string; state: string; commitSha: string | null };
const verdict = (over: { files?: string[]; headSha?: string; reviews?: Review[] } = {}) =>
  checkPreMergeDecision(target, {
    fetchState: async () => ({
      state: 'OPEN',
      files: [PROTECTED],
      headSha: 'h2',
      reviews: [],
      ...over,
    }),
  });
const approval = (over: Record<string, unknown> = {}) => ({
  resultJson: JSON.stringify({
    prNumber: 9,
    repository: 'owner/repo',
    headSha: 'h2',
    approvedAt: '2026-12-03T00:00:00.000Z',
    ...over,
  }),
});
const WAIT = { ok: false, reason: 'awaiting_human_approval' } as const;

beforeEach(() => {
  approvalRows = [];
  approvalUnreadable = false;
  approvalReads.mockClear();
});

describe('the merge case table (task 1742)', () => {
  test('protected path, no approval: waits', async () => {
    expect(await verdict()).toEqual(WAIT);
  });

  test('approved in the app on the current head: proceeds with that head', async () => {
    approvalRows = [approval()];
    expect(await verdict()).toEqual({ ok: true, headSha: 'h2' });
  });

  test('the head moved after the approval: waits again', async () => {
    approvalRows = [approval()];
    expect(await verdict({ headSha: 'h3' })).toEqual(WAIT);
  });

  test('a person approved the head on GitHub: proceeds without reading the record', async () => {
    approvalUnreadable = true;
    const reviews = [{ author: 'alice', state: 'APPROVED', commitSha: 'h2' }];
    expect(await verdict({ reviews })).toEqual({ ok: true, headSha: 'h2' });
    expect(approvalReads).not.toHaveBeenCalled();
  });

  test('no protected path: proceeds without reading the record', async () => {
    approvalUnreadable = true;
    expect(await verdict({ files: ['README.md'] })).toEqual({ ok: true, headSha: 'h2' });
    expect(approvalReads).not.toHaveBeenCalled();
  });

  test('protected path, no GitHub approval, unreadable record: held as lookup_failed', async () => {
    approvalUnreadable = true;
    expect(await verdict()).toEqual({ ok: false, reason: 'lookup_failed' });
  });

  test.each(['h2', 'h1'])(
    'a standing CHANGES_REQUESTED (made on %s) outranks the app approval',
    async (commitSha) => {
      approvalRows = [approval()];
      const reviews = [{ author: 'bob', state: 'CHANGES_REQUESTED', commitSha }];
      expect(await verdict({ reviews })).toEqual(WAIT);
    },
  );

  test('a withdrawn or bot CHANGES_REQUESTED does not outrank it', async () => {
    approvalRows = [approval()];
    for (const reviews of [
      [
        { author: 'bob', state: 'CHANGES_REQUESTED', commitSha: 'h1' },
        { author: 'bob', state: 'DISMISSED', commitSha: 'h1' },
      ],
      [{ author: 'x[bot]', state: 'CHANGES_REQUESTED', commitSha: 'h2' }],
    ]) {
      expect((await verdict({ reviews })).ok).toBe(true);
    }
  });

  test.each([
    ['another PR number', approval({ prNumber: 10 })],
    ['another repository', approval({ repository: 'owner/other' })],
    ['a broken record', { resultJson: '{not json' }],
    ['an empty record', { resultJson: null }],
    ['a JSON null record', { resultJson: 'null' }],
  ])('%s is not an approval', async (_name, row) => {
    approvalRows = [row];
    expect(await verdict()).toEqual(WAIT);
  });

  test('repository names differing only in case match', async () => {
    approvalRows = [approval({ repository: 'Owner/Repo' })];
    expect(await verdict()).toEqual({ ok: true, headSha: 'h2' });
  });

  test('only this task’s executed approval rows are read', async () => {
    await verdict();
    expect(approvalReads.mock.calls[0]![0]).toMatchObject({
      where: { taskId: 1, capabilityId: 'decision-inbox.pr-approval', status: 'executed' },
    });
  });
});
