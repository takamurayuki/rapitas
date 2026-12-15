/**
 * task-execution-sessions.aggregate.test
 *
 * The shared filter (several tasks, session mode) and the aggregate reads —
 * time, cost, counts and history — must go through the sessionId index.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  calls,
  db,
  executionReads,
  expectBySession,
  reset,
} from './task-execution-sessions.test-support';

const { taskExecutionFilter } = await import('./task-execution-sessions');
const { computeTaskActiveTime } = await import('../../agent-execution/task-active-time');
const { loadNextUpWaits } = await import('../../task/next-up-wait-reason');
const { resolveLastProgressAt } = await import('./auto-run-liveness');
const zero = await import('../workflow-reconciler-zero-progress');
const { readImplementerRuns } = await import('../implementation-summary/implementer-run');
const { loadImplementerSignals } = await import('../implementer-escalation');
const { loadImplementerRuns } = await import('../code-change-record/bounce-attribution');
const { evaluateRole } = await import('../../self-learning/prompt-evolution-runner');
const { resolvePhaseResumeDecision } = await import('../phase-session-resume');
const { resolveRoleProviderPreferences } = await import('../role-provider-resolver');
const { getTaskSpendUsd } = await import('../task-budget');
const { sumTaskWorkMinutes } = await import('../learning/task-work-time');
const { snapshotTaskMeasurements } = await import('../../task/task-measurement-snapshot');
const { gatherTaskState } = await import('../self-incident-evidence');
const { getRoleModelOutcomes } =
  await import('../../../routes/agents/agent-metrics/queries/role-model-outcomes/role-model-outcomes-query');
const { autoResumeInterruptedExecutions } = await import('../../agents/orchestrator/auto-resume');
const { recoverStaleExecutions } =
  await import('../../agents/orchestrator/stale-execution-recovery');
const { finishedPhaseRecently } = await import('../reconciler/sweep-candidates');
const { isVerifierStillRunning } = await import('../verify-settle-live-verifier');

const has = (text: string) => (read: { args: Record<string, unknown> }) =>
  JSON.stringify(read.args.where).includes(text);
const byId = has('"sessionId":');
/** The detector's own reads; its quiet-wait probe keeps a status-index filter. */
const own = () => executionReads().filter((read) => !has('"status":"running"')(read));
/** The finished-run reads (the next-up loader also probes live runs by status). */
const finished = () => executionReads().filter(has('completedAt'));
const running = (themeId: number, currentTaskId: number) => ({
  themeId,
  currentTaskId,
  status: 'running',
  updatedAt: new Date(0),
});
const providers = { phaseProviders: async () => ({ usable: ['claude'], excluded: [] }) as never };
const resume = {
  taskId: 7,
  role: 'implementer',
  workingDirectory: 'C:/w',
  agentType: 'claude-code',
};

const READS: Array<[string, () => Promise<unknown>]> = [
  ['aggregate: active time', () => computeTaskActiveTime(db, 7)],
  ['aggregate: last progress', () => resolveLastProgressAt(db, 7, 0)],
  ['aggregate: implementer runs', () => readImplementerRuns(7, db, async () => false)],
  ['aggregate: escalation signals', () => loadImplementerSignals('implementer', 7)],
  ['aggregate: phase resume reads by ids', () => resolvePhaseResumeDecision(resume as never)],
  ['aggregate: upstream provider', () => resolveRoleProviderPreferences('planner', 7, providers)],
  ['aggregate: task spend', () => getTaskSpendUsd(7)],
  ['aggregate: work minutes', () => sumTaskWorkMinutes(7)],
  ['aggregate: finished phase recently', () => finishedPhaseRecently(7, Date.now())],
];

describe('taskExecutionFilter', () => {
  beforeEach(() => reset());

  test('filter: empty inputs return null', async () => {
    expect(await taskExecutionFilter(db, [])).toBeNull();
    expect(calls).toHaveLength(0);
    reset({}, []);
    expect(await taskExecutionFilter(db, 7)).toBeNull();
    expect(await taskExecutionFilter(db, 7, { mode: 'workflow-planner' })).toBeNull();
    reset({ 'developerModeConfig.findUnique': () => null });
    expect(await taskExecutionFilter(db, 7)).toBeNull();
  });

  test('filter: multi-task and mode', async () => {
    reset({
      'developerModeConfig.findMany': () => [
        { agentSessions: [{ id: 1 }] },
        { agentSessions: [] },
        { agentSessions: [{ id: 2 }, { id: 3 }] },
      ],
    });
    const mode = { in: ['workflow-verifier'] };
    expect(await taskExecutionFilter(db, [7, 8, 9], { mode })).toEqual({
      sessionId: { in: [1, 2, 3] },
    });
    expect(calls[0].args).toEqual({
      where: { taskId: { in: [7, 8, 9] } },
      select: { agentSessions: { where: { mode }, select: { id: true } } },
    });
  });

  test('filter: a client without the config model keeps the relation filter', async () => {
    expect(await taskExecutionFilter({}, [7, 8], { mode: 'm' })).toEqual({
      session: { mode: 'm', config: { taskId: { in: [7, 8] } } },
    });
  });
});

describe('aggregate execution reads go through the sessionId index', () => {
  beforeEach(() => reset());

  test.each(READS)('%s', async (_name, read) => {
    await read();
    expectBySession(executionReads());
  });

  test.each(READS)('%s reads nothing when the task has no session', async (_name, read) => {
    reset({}, []);
    await read();
    expect(executionReads()).toHaveLength(0);
  });

  test('aggregate: multi-task ids and take limit', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({
      completedAt: new Date(1000 + i),
      session: { config: { taskId: 7 } },
    }));
    reset({ 'agentExecution.findMany': () => rows });
    await loadNextUpWaits(db, [7, 8]);
    const reads = finished();
    expectBySession(reads);
    expect(reads[0].args.take).toBe(50);
    const lookup = calls.find((c) => c.model === 'developerModeConfig');
    expect(lookup?.args.where).toEqual({ taskId: { in: [7, 8] } });
  });

  test('aggregate: next up waits', async () => {
    await loadNextUpWaits(db, [7]);
    expectBySession(finished());
  });

  const evaluateScoped = () => evaluateRole(db, 'implementer', new Date(0), [7]);

  test('aggregate: scoped role evaluation', async () => {
    await evaluateScoped();
    expectBySession(executionReads());
  });

  test('aggregate: unscoped role evaluation keeps the mode filter', async () => {
    await evaluateRole(db, 'implementer', new Date(0));
    expect(JSON.stringify(executionReads()[0].args.where)).toContain(
      '"session":{"mode":"workflow-implementer"}',
    );
  });

  test('aggregate: bounce attribution', async () => {
    await loadImplementerRuns(db, { taskIds: [7], since: new Date(0) });
    // The first read is not narrowed by task (every run since the window start).
    expectBySession(executionReads().slice(1));
  });

  test('aggregate: zero progress reads by ids', async () => {
    reset({ 'themeAutoRun.findMany': () => [running(1, 7)] });
    zero.resetZeroProgressTracker();
    await zero.detectZeroProgressWhileRunning(0);
    await zero.detectZeroProgressWhileRunning(24 * 60 * 60_000);
    expectBySession(own());
  });

  test('zero-progress: no session counts as zero and still alarms', async () => {
    reset({ 'themeAutoRun.findMany': () => [running(2, 8)] }, []);
    zero.resetZeroProgressTracker();
    await zero.detectZeroProgressWhileRunning(0);
    expect(await zero.detectZeroProgressWhileRunning(24 * 60 * 60_000)).toBe(1);
    expect(own()).toHaveLength(0);
  });

  test('aggregate: phase resume keeps only completed candidates', async () => {
    reset({
      'agentExecution.findMany': () => [{ id: 2, status: 'failed', claudeSessionId: 'x' }],
    });
    expect((await resolvePhaseResumeDecision(resume as never)).sessionId).toBeNull();
    const [read] = executionReads();
    expect((read.args.where as { status?: unknown }).status).toBeUndefined();
  });

  test('aggregate: upstream provider skips newer rows that are not completed', async () => {
    reset({
      'agentExecution.findMany': () => [
        { status: 'failed', modelName: 'gpt-5' },
        { status: 'completed', modelName: 'claude-sonnet-5' },
      ],
    });
    const result = await resolveRoleProviderPreferences('planner', 7, {
      phaseProviders: async () => ({ usable: ['openai', 'claude'], excluded: [] }) as never,
    });
    expect(result.preferredProvider).toBe('claude');
  });

  test('aggregate: measurement snapshot', async () => {
    reset({ 'task.findUnique': () => ({ createdAt: new Date(0), completedAt: new Date(1) }) });
    await snapshotTaskMeasurements(7, db);
    expectBySession(executionReads());
  });

  test('aggregate: self incident evidence', async () => {
    await gatherTaskState({ id: 7, status: 'in-progress' } as never, Date.now()).catch(() => {});
    // The live-run probe keeps its status-index filter; the any-run probe is by ids.
    expectBySession(executionReads().filter(byId));
    expect(executionReads().some(byId)).toBe(true);
  });

  test('aggregate: role model outcomes', async () => {
    reset({
      'agentExecution.findMany': (args) =>
        JSON.stringify(args.where).includes('createdAt')
          ? [{ session: { config: { taskId: 7 } } }]
          : [],
    });
    await getRoleModelOutcomes({ days: 7 });
    expectBySession(executionReads().slice(1));
  });

  const interrupted = {
    id: 5,
    completedAt: new Date(),
    output: '',
    session: { config: { task: { id: 7, themeId: null, status: 'todo', theme: null } } },
  };

  test('aggregate: auto resume successor check', async () => {
    reset({
      'userSettings.findFirst': () => ({ autoResumeInterruptedTasks: true }),
      'agentExecution.findUnique': () => interrupted,
    });
    await autoResumeInterruptedExecutions([5]);
    expectBySession(executionReads());
  });

  test('aggregate: stale recovery successor check', async () => {
    reset({
      'agentExecution.findMany': (args) =>
        JSON.stringify(args.where).includes('notIn')
          ? [{ id: 5, sessionId: 11, session: { config: { task: { id: 7 } } } }]
          : [],
    });
    await recoverStaleExecutions({
      prisma: db,
      activeExecutions: new Map(),
      serverStartedAt: new Date(),
    } as never).catch(() => {});
    // Only the successor check asks for ids after the stale row.
    expectBySession(executionReads().filter(has('"id":{"gt":5}')));
  });

  test('aggregate: live verifier just-exited probe', async () => {
    await isVerifierStillRunning(7);
    expectBySession(executionReads().filter(byId));
    expect(executionReads().some(byId)).toBe(true);
  });
});
