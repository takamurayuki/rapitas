/**
 * auto-merge-pending-conflict-tick tests
 *
 * Drives the REAL processCandidate (the watcher tick's per-candidate step) →
 * handlePendingTimeout → probe / head-watch / decision, with only gh, the DB and
 * the notifier faked. Task 1654 (PR #2029): a conflict-fix push four minutes
 * earlier was recorded as "ci timeout".
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

const mockMark = mock(async (..._a: unknown[]) => {});
const mockNotify = mock(async (..._a: unknown[]) => {});
mock.module('./auto-merge-checks', () => ({
  blockingChecks: () => new Set(['Lint Code']),
  evaluateAutoMergeChecks: () => 'pending',
  readPrChecks: async () => [{ name: 'Lint Code', bucket: 'pending' }],
  readMergeState: async () => 'DIRTY',
  readPrState: async () => 'open',
  readHeadSha: async () => 'sha',
  updatePrBranch: async () => true,
  readIsDraft: async () => false,
  ghPath: () => 'gh',
}));
mock.module('./auto-merge-notify', () => ({ notify: mockNotify }));
mock.module('./auto-merge-steps', () => ({
  handleGreenPr: async () => 'hold',
  handleMergeConflict: async () => true,
  markConflictResolved: async () => false,
  mark: mockMark,
}));

const conflictRows: Array<{ createdAt: Date }> = [];
mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findFirst: async (q: { where: { createdAt: { gt: Date } } }) =>
        conflictRows
          .filter((r) => r.createdAt > q.where.createdAt.gt)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
    },
  },
  ensureDatabaseConnection: async () => {},
}));

const { processCandidate } = await import('./auto-merge/process-candidate');
const { setPrViewRunnerForTests } = await import('./auto-merge-pending-probe');
const { resetHeadWatchForTests } = await import('./auto-merge-head-watch');
type Cand = Parameters<typeof processCandidate>[0];

const MIN = 60_000;
let view: { state: string; mergeStateStatus: string; headRefOid: string; commitAgoMin: number };
const ghRun = mock(async () =>
  JSON.stringify({
    state: view.state,
    mergeStateStatus: view.mergeStateStatus,
    headRefOid: view.headRefOid,
    commits: [{ committedDate: new Date(Date.now() - view.commitAgoMin * MIN).toISOString() }],
  }),
);

function candidate(waitedMin = 300): Cand {
  return {
    taskId: 1654,
    taskTitle: 't',
    prNumber: 2029,
    baseBranch: 'develop',
    cwd: '/repo',
    threshold: 0,
    completedAt: new Date(Date.now() - waitedMin * MIN),
    mode: 'merge',
    integrationId: 1,
    repository: 'o/r' as Cand['repository'],
  };
}
const filedAgo = (min: number) =>
  conflictRows.push({ createdAt: new Date(Date.now() - min * MIN) });
const tick = (c = candidate()) => processCandidate(c, new Set(['Lint Code']));

beforeEach(() => {
  resetHeadWatchForTests();
  setPrViewRunnerForTests(ghRun);
  conflictRows.length = 0;
  ghRun.mockClear();
  mockMark.mockClear();
  mockNotify.mockClear();
  view = { state: 'OPEN', mergeStateStatus: 'DIRTY', headRefOid: 'A', commitAgoMin: 400 };
});

describe('processCandidate past the CI window', () => {
  it('tick: DIRTY candidate with a conflict record is not marked', async () => {
    filedAgo(290);
    expect(await tick()).toBe('hold');
    expect(await tick()).toBe('hold'); // does not mark twice while suppressed
    expect(mockMark).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('probe is read once per tick past the window', async () => {
    filedAgo(290);
    await tick();
    expect(ghRun).toHaveBeenCalledTimes(1);
    await tick();
    expect(ghRun).toHaveBeenCalledTimes(2);
    await tick(candidate(30)); // inside the window: no GitHub read at all
    expect(ghRun).toHaveBeenCalledTimes(2);
  });

  it('tick: DIRTY without a conflict record still times out', async () => {
    expect(await tick()).toBe('clear');
    expect(mockMark).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  it('tick: conflict record older than since does not suppress', async () => {
    filedAgo(400); // before the wait began (300 min ago)
    expect(await tick()).toBe('clear');
    expect(mockMark).toHaveBeenCalledTimes(1);
  });

  it('tick: UNKNOWN is suppressed for 30 minutes after the conflict was filed, then times out', async () => {
    view.mergeStateStatus = 'UNKNOWN';
    filedAgo(20);
    expect(await tick()).toBe('hold');
    conflictRows.length = 0;
    filedAgo(40);
    expect(await tick()).toBe('clear');
    expect(mockMark).toHaveBeenCalledTimes(1);
  });

  it('tick: new head after the conflict push restarts the window (1654)', async () => {
    filedAgo(290);
    expect(await tick()).toBe('hold'); // DIRTY, head A observed
    view = { state: 'OPEN', mergeStateStatus: 'BLOCKED', headRefOid: 'B', commitAgoMin: 400 };
    expect(await tick()).toBe('hold'); // pushed: CI is running, commit date is old
    expect(mockMark).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('tick: head unchanged past the window still times out', async () => {
    view.mergeStateStatus = 'BLOCKED';
    expect(await tick()).toBe('clear');
    expect(mockMark).toHaveBeenCalledWith(
      1654,
      'auto_merge_blocked',
      expect.stringContaining('ci timeout'),
    );
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });
});
