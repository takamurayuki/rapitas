/**
 * jury-wait-resume テスト
 *
 * The wait on a silent jury: retries, the limit (injected clock), the handover
 * to a human and the release — over the REAL hold writer and reader, with an
 * in-memory database that evaluates the CAS conditions.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

type Where = Record<string, unknown>;
type TaskRow = Record<string, unknown> & { id: number };
type TransitionRow = {
  id: number;
  taskId: number;
  cause: string;
  metadata: string;
  createdAt: Date;
};

let tasks: TaskRow[] = [];
let transitions: TransitionRow[] = [];
let clock = 0;
let themeArmed = false;

function matches(row: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as Where[]).some((w) => matches(row, w));
    if (want && typeof want === 'object') {
      return (want as { in: unknown[] }).in.includes(row[key]);
    }
    return row[key] === want;
  });
}

function insert(data: Record<string, unknown>) {
  const metadata = data.metadata;
  transitions.push({
    ...(data as unknown as TransitionRow),
    id: transitions.length + 1,
    metadata: typeof metadata === 'string' ? metadata : JSON.stringify(metadata ?? {}),
    createdAt: new Date(clock),
  });
}

const db = {
  task: {
    findMany: async ({ where }: { where: Where }) => tasks.filter((t) => matches(t, where)),
    findUnique: async ({ where }: { where: { id: number } }) =>
      tasks.find((t) => t.id === where.id) ?? null,
    updateMany: async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
      const hit = tasks.filter((t) => matches(t, where));
      for (const t of hit) Object.assign(t, data);
      return { count: hit.length };
    },
  },
  workflowTransition: {
    create: async ({ data }: { data: Record<string, unknown> }) => insert(data),
    findFirst: async ({ where }: { where: Where }) =>
      transitions.filter((t) => matches(t, where)).at(-1) ?? null,
  },
  themeAutoRun: { findFirst: async () => ({ enabled: themeArmed }) },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
};
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../transition-recorder', () => ({
  recordTransition: async (t: Record<string, unknown>) => insert(t),
}));
mock.module('../../task/task-criteria-revision', () => ({
  readCriteriaRevision: async () => 'rev-1',
}));
mock.module('../../memory/timeline', () => ({ appendEvent: async () => ({ id: 1 }) }));

const runReview = mock(async (_p: unknown): Promise<Record<string, unknown>> => ({}));
mock.module('../../agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: runReview,
}));
const resolvePublishWorktree = mock(async (_id: number): Promise<string | null> => '/wt');
mock.module('../publish/workflow-auto-commit-binding', () => ({ resolvePublishWorktree }));
const hasLiveExecution = mock(async (_id: number) => false);
mock.module('../workflow-reconciler-undispatchable', () => ({ hasLiveExecution }));
mock.module('../verify-completion-inflight', () => ({
  hasVerifyCompletionInFlight: () => false,
}));
const advanceWorkflow = mock(async (_id: number, _lang: string) => ({}));
mock.module('../workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow }) },
}));
mock.module('../github-outage/gate', () => ({ observeGithubOutage: async () => {} }));
mock.module('../github-outage/publish-resume', () => ({ resumePublishWaits: async () => {} }));

const wait = await import('./jury-wait-resume');
const { holdFromReview } = await import('../review-hold');
const { probeReviewHold, clearReviewHold } = await import('../review-hold-state');
const { observeGithubOutageAndResume } = await import('../github-outage/tick');

const MIN = 60_000;
const START = Date.UTC(2026, 11, 8, 21, 24);
const FINDING = { severity: 'major' as const, summary: '祖先保護が外れる', gating: true };

const waitingReview = {
  severity: 70,
  reasons: ['レビュー不成立'],
  findings: [FINDING],
  awaitingHuman: { reason: 'jury_wait_unresolved_findings' as const, detail: '待機中' },
};
const stillSilent = { verdict: 'hold', ...waitingReview };

async function holdTask(id = 1) {
  tasks.push({
    id,
    status: 'in-progress',
    workflowStatus: 'in_progress',
    haltReason: null,
    autoRunExcluded: false,
    themeId: 3,
  });
  await holdFromReview({
    taskId: id,
    review: waitingReview,
    source: 'http_save',
    fromStatus: 'in_progress',
  });
}

async function pass(elapsedMs: number) {
  clock = START + elapsedMs;
  await wait.resumeJuryWaits();
}

const reasonOf = async (id = 1) => {
  const p = await probeReviewHold(id);
  return p.state === 'held' ? p.hold.reason : p.state;
};

const humanResolves = async (action: 'accept' | 'override') => {
  const p = await probeReviewHold(1);
  if (p.state !== 'held') throw new Error('not held');
  await clearReviewHold({ taskId: 1, action, resolvedBy: 'user', hold: p.hold });
};

const released = () => transitions.filter((t) => t.cause === wait.JURY_WAIT_RELEASED_CAUSE);

beforeEach(() => {
  tasks = [];
  transitions = [];
  clock = START;
  themeArmed = false;
  wait._setJuryWaitDepsForTests({ now: () => clock });
  runReview.mockReset().mockResolvedValue(stillSilent);
  resolvePublishWorktree.mockReset().mockResolvedValue('/wt');
  hasLiveExecution.mockReset().mockResolvedValue(false);
  advanceWorkflow.mockClear();
});

describe('hold and read back', () => {
  test('real holdFromReview then probeReviewHold returns jury_wait_unresolved_findings', async () => {
    await holdTask();
    expect(await reasonOf()).toBe('jury_wait_unresolved_findings');
  });
});

describe('the limit and the interval', () => {
  test('retries before the limit', async () => {
    await holdTask();
    await pass(30 * MIN - 1);
    expect(runReview).toHaveBeenCalledWith({ taskId: 1, worktreePath: '/wt' });
    expect(await reasonOf()).toBe('jury_wait_unresolved_findings');
  });

  test('expires at exactly the limit; real switch then probeReviewHold returns jury_wait_expired', async () => {
    await holdTask();
    await pass(30 * MIN);
    expect(runReview).not.toHaveBeenCalled();
    const p = await probeReviewHold(1);
    expect(p).toMatchObject({
      state: 'held',
      hold: { reason: 'jury_wait_expired', criteriaRevision: 'rev-1', heldAt: 'in_progress' },
    });
    expect(p.state === 'held' && p.hold.detail).toContain('30分');
    expect(p.state === 'held' && p.hold.findings).toHaveLength(1);
    expect(tasks[0].resumeCondition).toContain('30分');
  });

  test('an expired hold is written once however often the pass runs', async () => {
    await holdTask();
    await pass(31 * MIN);
    const rows = transitions.length;
    await pass(40 * MIN);
    expect(transitions).toHaveLength(rows);
  });

  test('throttles retries within the interval', async () => {
    await holdTask();
    await pass(1 * MIN);
    await pass(1 * MIN + 3 * MIN - 1000);
    expect(runReview).toHaveBeenCalledTimes(1);
    await pass(4 * MIN);
    expect(runReview).toHaveBeenCalledTimes(2);
  });
});

describe('what a retry does', () => {
  test('split seats with a hold result switch to a human, not release', async () => {
    await holdTask();
    runReview.mockResolvedValue({
      verdict: 'hold',
      severity: 60,
      reasons: [],
      findings: [FINDING],
      seats: [{ verdict: 'pass' }, { verdict: 'fail' }],
      awaitingHuman: { reason: 'unresolved_dispute', detail: '割れました' },
    });
    await pass(1 * MIN);
    expect(await reasonOf()).toBe('unresolved_dispute');
    expect(released()).toHaveLength(0);
    expect(advanceWorkflow).not.toHaveBeenCalled();
  });

  test.each(['pass', 'fail'])('decided retry releases and re-dispatches (%s)', async (verdict) => {
    await holdTask();
    runReview.mockResolvedValue({ verdict, severity: 0, reasons: [] });
    await pass(1 * MIN);
    expect(await reasonOf()).toBe('clear');
    expect(tasks[0].haltReason).toBeNull();
    expect(released()).toHaveLength(1);
    expect(advanceWorkflow).toHaveBeenCalledTimes(1);
  });

  test('an armed theme is left to pick the released task up', async () => {
    await holdTask();
    themeArmed = true;
    runReview.mockResolvedValue({ verdict: 'pass', severity: 0, reasons: [] });
    await pass(1 * MIN);
    expect(released()).toHaveLength(1);
    expect(advanceWorkflow).not.toHaveBeenCalled();
  });

  test('still unavailable keeps waiting', async () => {
    await holdTask();
    await pass(1 * MIN);
    runReview.mockResolvedValue({ verdict: 'unknown', severity: 0, reasons: [] });
    await pass(5 * MIN);
    runReview.mockRejectedValue(new Error('boom'));
    await pass(9 * MIN);
    resolvePublishWorktree.mockResolvedValue(null);
    await pass(13 * MIN);
    expect(runReview).toHaveBeenCalledTimes(3);
    expect(await reasonOf()).toBe('jury_wait_unresolved_findings');
    expect(advanceWorkflow).not.toHaveBeenCalled();
  });

  // Releasing it would leave a task reading as verified, with no verifier to run.
  test('a wait held at verify_done is never released, only handed over at the limit', async () => {
    await holdTask();
    tasks[0].workflowStatus = 'verify_done';
    runReview.mockResolvedValue({ verdict: 'fail', severity: 80, reasons: [] });
    await pass(1 * MIN);
    expect(runReview).not.toHaveBeenCalled();
    expect(released()).toHaveLength(0);
    expect(await reasonOf()).toBe('jury_wait_unresolved_findings');
    await pass(30 * MIN);
    expect(await reasonOf()).toBe('jury_wait_expired');
  });

  test('skips a task with a live execution', async () => {
    await holdTask();
    hasLiveExecution.mockResolvedValue(true);
    await pass(31 * MIN);
    expect(runReview).not.toHaveBeenCalled();
    expect(await reasonOf()).toBe('jury_wait_unresolved_findings');
  });

  test('leaves an excluded task to its owner', async () => {
    await holdTask();
    tasks[0].autoRunExcluded = true;
    await pass(31 * MIN);
    expect(runReview).not.toHaveBeenCalled();
    expect(await reasonOf()).toBe('jury_wait_unresolved_findings');
  });

  test('one failing task does not stop the others', async () => {
    await holdTask(1);
    await holdTask(2);
    hasLiveExecution.mockRejectedValueOnce(new Error('db'));
    await pass(1 * MIN);
    expect(runReview).toHaveBeenCalledTimes(1);
  });
});

describe('concurrency', () => {
  test('resumeJuryWaits is single-flight', async () => {
    const listHeldTaskIds = mock(async () => [] as number[]);
    wait._setJuryWaitDepsForTests({ listHeldTaskIds });
    await Promise.all([wait.resumeJuryWaits(), wait.resumeJuryWaits()]);
    expect(listHeldTaskIds).toHaveBeenCalledTimes(1);
  });

  test('a failing listing never throws', async () => {
    wait._setJuryWaitDepsForTests({
      listHeldTaskIds: async () => {
        throw new Error('db');
      },
    });
    await expect(wait.resumeJuryWaits()).resolves.toBeUndefined();
  });

  test('switch is refused after a human resolved the hold', async () => {
    await holdTask();
    await humanResolves('accept');
    const rows = transitions.length;
    const switched = await wait.switchJuryWaitHold(1, 'in_progress', {
      reason: 'jury_wait_expired',
      detail: 'x',
      findings: [],
    });
    expect(switched).toBe(false);
    expect(transitions).toHaveLength(rows);
    expect(tasks[0].haltReason).toBeNull();
  });

  test('release is refused after a human resolved the hold', async () => {
    await holdTask();
    runReview.mockImplementation(async () => {
      await humanResolves('override');
      return { verdict: 'pass', severity: 0, reasons: [] };
    });
    await pass(1 * MIN);
    expect(released()).toHaveLength(0);
    expect(advanceWorkflow).not.toHaveBeenCalled();
  });

  test('release is refused once the hold is no longer a wait', async () => {
    await holdTask();
    await holdFromReview({
      taskId: 1,
      review: { severity: 1, reasons: ['r'] },
      source: 'http_save',
      fromStatus: 'in_progress',
    });
    expect(await wait.releaseJuryWaitHold(1, 'in_progress')).toBe(false);
    expect(await reasonOf()).toBe('jury_unavailable_high_risk');
  });
});

describe('production entry', () => {
  test('observeGithubOutageAndResume drives the jury-wait pass', async () => {
    await holdTask();
    clock = START + MIN;
    await observeGithubOutageAndResume();
    for (let i = 0; i < 100 && runReview.mock.calls.length === 0; i++) await Bun.sleep(10);
    expect(runReview).toHaveBeenCalledTimes(1);
  });
});
