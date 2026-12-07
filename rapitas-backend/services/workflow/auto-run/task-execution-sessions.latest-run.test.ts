/**
 * task-execution-sessions.latest-run.test
 *
 * Each production entry point that asks for a task's newest execution must find
 * it through the sessionId index, and behave as before when the task has none.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { db, executionReads, expectBySession, reset } from './task-execution-sessions.test-support';

const guard = await import('../publication-cancellation-guard');
const { defaultSelfCheckDeps } = await import('../self-check/self-check-apply');
const { readTaskState } = await import('../../supervision/ask-rapi/ask-rapi-state');
const { loadRunningAgent } = await import('../../assistant/status/status-inquiry');
const { judgeVerifierEligibility } = await import('../verifier-eligibility');
const { resolveExecutor } = await import('../../ai/model-tier-table/executor-model');
const { findOutcomeModel } = await import('../outcome-telemetry');
const { handleWallClockTimeoutFailure } = await import('../wall-clock-repeat-halt');
const { gatherSupervisorEvidence } = await import('../supervisor-incident-evidence');
const { lastExecutionOf } = await import('../zero-progress/zero-progress-lookups');
const queries = await import('../../agent-execution/execution-queries');
const { continueExecution } = await import('../../agent-execution/execution-continue');
const { createDefaultDeviationDeps } =
  await import('../../../routes/workflow/deviation/deviation-deps');
const { findReasoningTraceExecutionId } =
  await import('../../../routes/workflow/handlers/file-save/verify-commit-pr-side-effects');

const task = { id: 7, themeId: null, workflowStatus: 'in_progress', autoRunExcluded: false };

const READS: Array<[string, () => Promise<unknown>]> = [
  ['latest-run: publication guard', () => guard.isLatestExecutionCancelled(7)],
  ['latest-run: self check reads by ids', () => defaultSelfCheckDeps().latestExecutionId(7)],
  ['latest-run: ask rapi', () => readTaskState(db, 7, { env: {}, isStopping: async () => false })],
  ['latest-run: status inquiry', () => loadRunningAgent(db, 7)],
  ['latest-run: verifier eligibility mode list', () => judgeVerifierEligibility(7)],
  ['latest-run: executor model', () => resolveExecutor(7)],
  ['latest-run: outcome record', () => findOutcomeModel(7)],
  [
    'latest-run: wall clock halt',
    () =>
      handleWallClockTimeoutFailure(
        {
          taskId: 7,
          phase: 'in_progress',
          error: 'Execution exceeded its wall-clock timeout; partial work was preserved.',
        } as never,
        { prisma: db },
      ),
  ],
  ['latest-run: supervisor evidence', () => gatherSupervisorEvidence({ id: 7 })],
  ['latest-run: zero progress diagnosis', () => lastExecutionOf(7)],
  ['latest-run: execution service latest', () => queries.getLatestExecution(db, 7)],
  ['latest-run: reset reads by ids', () => queries.resetExecutionState(db, 7).catch(() => {})],
  ['latest-run: execution service continue', () => continueExecution(db, 7).catch(() => {})],
  ['latest-run: deviation executions', () => createDefaultDeviationDeps().findExecutions(7)],
  ['latest-run: reasoning trace id', () => findReasoningTraceExecutionId(7)],
];

const handlers = {
  'task.findUnique': () => ({ ...task, workingDirectory: 'C:/w', theme: null }),
};

describe('newest-execution reads go through the sessionId index', () => {
  beforeEach(() => reset(handlers));

  test.each(READS)('%s', async (_name, read) => {
    await read();
    expectBySession(executionReads());
  });

  test.each(READS)('%s reads nothing when the task has no session', async (_name, read) => {
    reset(handlers, []);
    await read();
    expect(executionReads()).toHaveLength(0);
  });

  test('latest-run: verifier eligibility asks only for review-role sessions', async () => {
    let select = '';
    reset({
      'developerModeConfig.findUnique': (args) => {
        select = JSON.stringify(args.select);
        return { agentSessions: [] };
      },
    });
    expect(await judgeVerifierEligibility(7)).toEqual({ status: 'no_verifier_run' });
    expect(select).toContain('workflow-verifier');
  });

  test('latest-run: createdAt ties keep id order', async () => {
    await guard.isLatestExecutionCancelled(7);
    expect(executionReads()[0].args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  test('latest-run: continue keeps requested session', async () => {
    await continueExecution(db, 7, { sessionId: 12 }).catch(() => {});
    const where = executionReads()[0].args.where as { AND: unknown[] };
    expect(where.AND).toEqual([{ sessionId: { in: [11, 12] } }, { sessionId: 12 }]);
  });

  test('latest-run: continue rejects foreign session', async () => {
    // The task owns 11 and 12; asking for 99 must not widen to another task's run.
    reset({
      ...handlers,
      'agentExecution.findFirst': (args) =>
        JSON.stringify(args.where).includes('"in":[11,12]') ? null : { id: 1, status: 'failed' },
    });
    await expect(continueExecution(db, 7, { sessionId: 99 })).rejects.toThrow(
      '継続可能な実行が見つかりません',
    );
    expectBySession(executionReads());
  });

  test('latest-run: verify repair receipt mismatch is rejected', async () => {
    const { commitVerifyRepair } = await import('../verify-repair-commit');
    const at = new Date(0);
    reset({
      'task.findUnique': () => ({
        status: 'in-progress',
        workflowStatus: 'in_progress',
        updatedAt: at,
      }),
      'agentExecution.findFirst': () => ({ id: 9, status: 'completed' }),
    });
    const result = await commitVerifyRepair(db, {
      taskId: 7,
      updatedAt: at,
      workflowStatus: 'in_progress',
      executionId: 8,
      max: 3,
      reason: 'r',
      verifyContent: 'v',
      caller: 'test',
    });
    expect(result).toEqual({ committed: false, reason: 'execution_superseded' });
  });

  test('guard: stale ids with newer stop intent withholds', async () => {
    reset({
      'agentExecution.findFirst': () => ({ id: 1, status: 'completed', startedAt: new Date(0) }),
      'workflowTransition.findFirst': () => ({
        cause: 'manual_execution_stop_revert',
        createdAt: new Date(),
      }),
    });
    expect(await guard.isLatestExecutionCancelled(7)).toBe(true);
  });

  test('guard: id lookup failure withholds publication', async () => {
    reset({
      'developerModeConfig.findUnique': () => {
        throw new Error('db down');
      },
    });
    expect(await guard.isLatestExecutionCancelled(7)).toBe(true);
    expect(executionReads()).toHaveLength(0);
  });
});
