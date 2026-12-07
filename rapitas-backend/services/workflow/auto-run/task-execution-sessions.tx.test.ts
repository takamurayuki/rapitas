/**
 * task-execution-sessions.tx.test
 *
 * The decisions taken inside a transaction must resolve the session ids and
 * read the executions on that same transaction client, through the sessionId
 * index — never on the outer client.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  calls,
  db,
  executionReads,
  expectBySession,
  reset,
} from './task-execution-sessions.test-support';

const { attemptVerifyRepair } = await import('../verify-self-repair');
const { commitVerifyRepair } = await import('../verify-repair-commit');
const { readRepairQueueEligibility } = await import('../verify-repair-queue');
const { commitReviewedDecision } = await import('../requirement-replan-decision');
const { attemptRequirementReplan } = await import('../requirement-replan-service');
const { blockReviewedEmptyDiff } = await import('../reviewed-empty-diff');
const { settleStoppedTasks } = await import('../../agents/settle-stopped-tasks');

const AT = new Date('2026-12-07T00:00:00Z');
const task = (workflowStatus = 'in_progress') => ({
  id: 7,
  title: 't',
  description: 'd',
  goals: '[]',
  constraints: '[]',
  acceptanceCriteria: '[]',
  status: 'in-progress',
  workflowStatus,
  workflowMode: 'comprehensive',
  updatedAt: AT,
  themeId: null,
});

/** Every session lookup and execution read happened on the transaction client. */
function expectOnTx(reads = executionReads(['findFirst'])): void {
  expectBySession(reads);
  expect(reads.map((r) => r.client)).toEqual(reads.map(() => 'tx'));
  const lookups = calls.filter((c) => c.model === 'developerModeConfig' && c.client === 'tx');
  expect(lookups.length).toBeGreaterThan(0);
}

const admission = {
  taskId: 7,
  updatedAt: AT,
  workflowStatus: 'in_progress',
  executionId: null,
  max: 3,
  reason: 'r',
  verifyContent: 'v',
  caller: 'test',
};

describe('transactional reads go through the sessionId index on tx', () => {
  beforeEach(() => reset({ 'task.findUnique': () => task() }));

  test('tx: repair commit reads ids on tx', async () => {
    await commitVerifyRepair(db, admission).catch(() => {});
    expectOnTx();
  });

  test('tx: repair commit without any session still rejects a stale receipt', async () => {
    reset({ 'task.findUnique': () => task() }, []);
    const result = await commitVerifyRepair(db, { ...admission, executionId: 5 });
    expect(result).toEqual({ committed: false, reason: 'execution_superseded' });
    expect(executionReads()).toHaveLength(0);
  });

  test('tx: attemptVerifyRepair reads by session ids from its entry point', async () => {
    await attemptVerifyRepair(7, 'in_progress', 'r', 'v').catch(() => {});
    expectBySession(executionReads(['findFirst']));
  });

  test('tx: queue eligibility reads ids on tx', async () => {
    const tx = await (
      db as unknown as { $transaction: (f: (t: never) => unknown) => never }
    ).$transaction((t) => t);
    await readRepairQueueEligibility(tx, 7, {
      workflowStatus: 'in_progress',
      updatedAt: AT,
      executionId: null,
    } as never);
    expectOnTx();
  });

  test('tx: replan decision reads ids on tx', async () => {
    await commitReviewedDecision(db, 7, AT, {
      verdict: { kind: 'none' },
      executionId: null,
    } as never).catch(() => {});
    expectOnTx();
  });

  test('tx: replan service reads ids on tx', async () => {
    reset({
      'task.findUnique': () => task('verify_done'),
      'workflowFile.findMany': () => [
        { fileType: 'plan', content: 'p' },
        { fileType: 'verify', content: 'v' },
      ],
    });
    await attemptRequirementReplan(db, 7, (async () => ({
      verdict: { kind: 'unknown', reason: 'x' },
    })) as never).catch(() => {});
    expectOnTx();
  });

  test('tx: empty diff reads ids on tx', async () => {
    await blockReviewedEmptyDiff(db, { taskId: 7, executionId: null } as never, 'r').catch(
      () => {},
    );
    expectOnTx();
  });

  test('tx: settle stopped reads ids on tx', async () => {
    reset({
      'task.findUnique': () => task(),
      'agentExecution.findMany': () => [{ session: { config: { taskId: 7 } } }],
    });
    await settleStoppedTasks(db, [5]);
    expectOnTx();
  });

  test('tx: settle stopped leaves a task without sessions unchanged', async () => {
    reset(
      {
        'task.findUnique': () => task(),
        'agentExecution.findMany': () => [{ session: { config: { taskId: 7 } } }],
      },
      [],
    );
    expect(await settleStoppedTasks(db, [5])).toEqual([]);
    expect(executionReads(['findFirst'])).toHaveLength(0);
    expect(calls.some((c) => c.model === 'task' && c.method === 'updateMany')).toBe(false);
  });
});
