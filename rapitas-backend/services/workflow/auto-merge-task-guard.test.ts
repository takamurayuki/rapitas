import { test, expect, mock } from 'bun:test';
const task = mock(async () => ({ status: 'in-progress', themeId: 1 }));
const run = mock(async () => ({ enabled: true, status: 'running' }));
const stopIntent = mock(async (): Promise<{ createdAt: Date } | null> => null);
// Latest AgentExecution for the task — the durable record of a stop request
// (task 895). Default: a live run, so the pre-existing cases are unaffected.
const latestExecution = mock(
  async (): Promise<{ id: number; status: string } | null> => ({ id: 1, status: 'running' }),
);
mock.module('../../config/database', () => ({
  prisma: {
    task: { findUnique: task },
    themeAutoRun: { findFirst: run },
    agentExecution: { findFirst: latestExecution },
    workflowTransition: { findFirst: stopIntent },
    // Task 1742: no in-app approval is recorded in these cases.
    assistantAction: { findMany: async () => [] },
  },
}));
const { canContinueAutoMerge } = await import('./auto-merge-task-guard');
test('honors stopped themes and cancellation, and fails closed on DB failure', async () => {
  expect(await canContinueAutoMerge(1)).toBe(true);
  run.mockResolvedValueOnce({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(1)).toBe(false);
  task.mockResolvedValueOnce({ status: 'cancelled', themeId: 1 });
  expect(await canContinueAutoMerge(1)).toBe(false);
  task.mockRejectedValueOnce(new Error('db unavailable'));
  expect(await canContinueAutoMerge(1)).toBe(false);
});

test('最新実行がcancelledならタスクが進行中に見えてもマージ/完了を止める (task 895)', async () => {
  latestExecution.mockResolvedValueOnce({ id: 9, status: 'cancelled' });
  expect(await canContinueAutoMerge(1)).toBe(false);
});

test('過去のcancelled履歴だけでは、最新が完了済みの正当な実行をブロックしない (task 895)', async () => {
  // The guard reads only the LATEST row; an older cancelled execution is not it.
  latestExecution.mockResolvedValueOnce({ id: 12, status: 'completed' });
  expect(await canContinueAutoMerge(1)).toBe(true);
});

test('実行が1件も無いタスクはキャンセル扱いにしない (task 895)', async () => {
  latestExecution.mockResolvedValueOnce(null);
  expect(await canContinueAutoMerge(1)).toBe(true);
});

test('a durable stop or unreadable stop history withholds merge even while execution looks running', async () => {
  stopIntent.mockResolvedValueOnce({ createdAt: new Date() });
  expect(await canContinueAutoMerge(1)).toBe(false);
  stopIntent.mockRejectedValueOnce(new Error('stop history unavailable'));
  expect(await canContinueAutoMerge(1)).toBe(false);
  expect(await canContinueAutoMerge(1)).toBe(true);
});

// Trial #1499: a task run by hand while the theme's auto-run was off had its
// PR merged by a person, and stayed at verify_done — the off toggle withheld
// the completion. A landed merge needs only the stop checks.
test('a merge that already landed completes while auto-run is off, but not after a stop', async () => {
  run.mockResolvedValue({ enabled: false, status: 'idle' });
  expect(await canContinueAutoMerge(1)).toBe(false);
  expect(await canContinueAutoMerge(1, { mergeLanded: true })).toBe(true);
  latestExecution.mockResolvedValueOnce({ id: 9, status: 'cancelled' });
  expect(await canContinueAutoMerge(1, { mergeLanded: true })).toBe(false);
  task.mockResolvedValueOnce({ status: 'cancelled', themeId: 1 });
  expect(await canContinueAutoMerge(1, { mergeLanded: true })).toBe(false);
  run.mockResolvedValue({ enabled: true, status: 'running' });
});

// Task 1537: the pre-merge decision check reads the PR fresh, before the inbox's 60s sync.
const { checkPreMergeDecision } = await import('./auto-merge-task-guard');
const target = { taskId: 1, prNumber: 9, repository: 'owner/repo2', cwd: '/wt' };
const pr = (over: Record<string, unknown> = {}) => ({
  state: 'OPEN',
  files: ['rapitas-backend/services/agents/verification/x.ts'],
  headSha: 'h2',
  reviews: [] as Array<{ author: string; state: string; commitSha: string | null }>,
  ...over,
});
const withState = (state: ReturnType<typeof pr> | Error) => ({
  fetchState: mock(async () => {
    if (state instanceof Error) throw state;
    return state;
  }),
});

test('a protected-path PR without a person’s approval waits, even while autoRunExcluded is false', async () => {
  expect(await checkPreMergeDecision(target, withState(pr()))).toEqual({
    ok: false,
    reason: 'awaiting_human_approval',
  });
});

test('an old-head, withdrawn or bot approval does not count; the current-head approval does', async () => {
  const cases: Array<[ReturnType<typeof pr>['reviews'], boolean]> = [
    [[{ author: 'alice', state: 'APPROVED', commitSha: 'h1' }], false],
    [
      [
        { author: 'alice', state: 'APPROVED', commitSha: 'h2' },
        { author: 'alice', state: 'DISMISSED', commitSha: 'h2' },
      ],
      false,
    ],
    [[{ author: 'renovate[bot]', state: 'APPROVED', commitSha: 'h2' }], false],
    [[{ author: 'alice', state: 'APPROVED', commitSha: 'h2' }], true],
  ];
  for (const [reviews, ok] of cases) {
    const v = await checkPreMergeDecision(target, withState(pr({ reviews })));
    expect(v.ok).toBe(ok);
    if (v.ok) expect(v.headSha).toBe('h2');
  }
});

test('a PR touching no protected path proceeds under the existing guards', async () => {
  const deps = withState(pr({ files: ['README.md'] }));
  expect(await checkPreMergeDecision(target, deps)).toEqual({ ok: true, headSha: 'h2' });
  expect(deps.fetchState).toHaveBeenCalledWith(target);
});

test('a failed lookup, a non-open PR or an unknown head holds the merge', async () => {
  for (const s of [new Error('gh failed'), pr({ state: 'CLOSED' }), pr({ headSha: null })]) {
    expect(await checkPreMergeDecision(target, withState(s as never))).toMatchObject({
      ok: false,
      reason: 'lookup_failed',
    });
  }
});

test('an exclusion or a stop that landed during the GitHub read holds the merge', async () => {
  const deps = withState(pr({ files: ['README.md'] }));
  task.mockResolvedValueOnce({ status: 'in-progress', themeId: 1 });
  task.mockResolvedValueOnce({ status: 'in-progress', themeId: 1, autoRunExcluded: true } as never);
  expect(await checkPreMergeDecision(target, deps)).toEqual({ ok: false, reason: 'excluded' });
  latestExecution.mockResolvedValueOnce({ id: 9, status: 'cancelled' });
  expect(await checkPreMergeDecision(target, deps)).toEqual({ ok: false, reason: 'stopped' });
});

// Task 1666: a theme that is idle only because nothing is selectable was not
// stopped by anyone, so its verified PRs must still merge (PR #1799 sat 16h).
const themeRow = (enabled: boolean, status: string, idleStoppedAt: Date | null = null) =>
  ({ enabled, status, idleStoppedAt }) as never;

test('an enabled idle theme lets its verified, in-progress task merge (task 1666)', async () => {
  run.mockResolvedValueOnce(themeRow(true, 'idle'));
  task.mockResolvedValueOnce({
    status: 'in-progress',
    themeId: 1,
    workflowStatus: 'verify_done',
  } as never);
  expect(await canContinueAutoMerge(1)).toBe(true);
});

test.each([
  ['disabled idle, stopped by the idle timer', themeRow(false, 'idle', new Date())],
  ['disabled idle, stopped by a person', themeRow(false, 'idle')],
  ['disabled running', themeRow(false, 'running')],
  ['enabled paused', themeRow(true, 'paused')],
  ['enabled paused_user', themeRow(true, 'paused_user')],
  ['enabled paused_approval', themeRow(true, 'paused_approval')],
  ['enabled stopping', themeRow(true, 'stopping')],
  ['enabled unknown status', themeRow(true, 'something_new')],
])('a theme that is %s still withholds the merge (task 1666)', async (_name, row) => {
  run.mockResolvedValueOnce(row);
  expect(await canContinueAutoMerge(1)).toBe(false);
});

test('an idle theme passes the pre-merge decision, but an excluded task does not (task 1666)', async () => {
  const deps = withState(pr({ files: ['README.md'] }));
  run.mockResolvedValueOnce(themeRow(true, 'idle'));
  expect(await checkPreMergeDecision(target, deps)).toEqual({ ok: true, headSha: 'h2' });

  run.mockResolvedValueOnce(themeRow(true, 'idle'));
  task.mockResolvedValueOnce({ status: 'in-progress', themeId: 1 });
  task.mockResolvedValueOnce({ status: 'in-progress', themeId: 1, autoRunExcluded: true } as never);
  expect(await checkPreMergeDecision(target, deps)).toEqual({ ok: false, reason: 'excluded' });
});

test('an idle theme does not override a stop, nor an unreadable theme row (task 1666)', async () => {
  run.mockResolvedValueOnce(themeRow(true, 'idle'));
  latestExecution.mockResolvedValueOnce({ id: 9, status: 'cancelled' });
  expect(await canContinueAutoMerge(1)).toBe(false);

  run.mockRejectedValueOnce(new Error('theme row unreadable'));
  expect(await canContinueAutoMerge(1)).toBe(false);
});
