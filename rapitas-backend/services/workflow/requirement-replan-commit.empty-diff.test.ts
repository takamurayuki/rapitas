/**
 * requirement-replan-commit.empty-diff.test
 *
 * The empty-diff hold, preflight admission and planner dispatch.
 * Split from the test file for the file-size limit (task 1669).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  db,
  review,
  commit,
  setupReplanDb,
  teardownReplanDb,
  prepareCompletion,
} from './requirement-replan-commit.fixture';
import { reviewedReplanTransition } from './requirement-replan-dispatch';
import { blockReviewedEmptyDiff } from './reviewed-empty-diff';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { advanceReviewedVerify, assertReviewedTaskCurrent } from './requirement-replan-commit';
import { RequirementReplanHeldError } from '../../middleware/error-handler';
import { attemptRequirementReplan } from './requirement-replan-service';

beforeEach(setupReplanDb);
afterEach(teardownReplanDb);

async function emptyDiffReceipt() {
  await prepareCompletion();
  const client = db as unknown as PostgresClient;
  const reviewed = await attemptRequirementReplan(client, 1, async () => ({
    ...review,
    verdict: { kind: 'no_mismatch', reason: 'requirements match' },
  }));
  return advanceReviewedVerify(client, reviewed.completionReceipt!);
}

test('empty-diff hold rolls back when its audit fails in SQLite', async () => {
  const receipt = await emptyDiffReceipt();
  await db.$executeRawUnsafe(
    "CREATE TRIGGER reject_empty_diff BEFORE INSERT ON WorkflowTransition WHEN NEW.cause = 'verify_no_changes' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
  );
  await expect(
    blockReviewedEmptyDiff(db as unknown as PostgresClient, receipt, 'no_changes'),
  ).rejects.toThrow();
  expect(
    await db.task.findUnique({ where: { id: 1 }, select: { status: true, updatedAt: true } }),
  ).toEqual({
    status: 'in-progress',
    updatedAt: receipt.evaluatedUpdatedAt,
  });
  expect(await db.workflowTransition.count({ where: { cause: 'verify_no_changes' } })).toBe(0);
});

test('empty-diff hold does not overwrite a stopped task in SQLite', async () => {
  const receipt = await emptyDiffReceipt();
  await db.task.updateMany({ where: { id: 1 }, data: { status: 'todo' } });
  await expect(
    blockReviewedEmptyDiff(db as unknown as PostgresClient, receipt, 'no_changes'),
  ).rejects.toThrow('task changed');
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'todo',
  });
  expect(await db.workflowTransition.count({ where: { cause: 'verify_no_changes' } })).toBe(0);
});

test('concurrent empty-diff holds create only one durable hold', async () => {
  const receipt = await emptyDiffReceipt();
  const results = await Promise.allSettled(
    [1, 2].map(() =>
      blockReviewedEmptyDiff(db as unknown as PostgresClient, receipt, 'no_changes'),
    ),
  );
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(
    await db.task.findUnique({ where: { id: 1 }, select: { status: true, workflowStatus: true } }),
  ).toEqual({ status: 'blocked', workflowStatus: 'verify_done' });
  expect(await db.workflowTransition.count({ where: { cause: 'verify_no_changes' } })).toBe(1);
});

test('empty-diff audit preserves a readable diagnostic and gate reason', async () => {
  const receipt = await emptyDiffReceipt();
  await blockReviewedEmptyDiff(db as unknown as PostgresClient, receipt, 'no_changes');
  const audit = await db.workflowTransition.findFirst({
    where: { cause: 'verify_no_changes' },
    select: { invariantMessage: true, metadata: true, invariantViolation: true },
  });
  expect(audit?.invariantMessage).toContain('without implementation changes');
  expect(audit?.invariantMessage).not.toContain('???');
  expect(JSON.parse(audit!.metadata)).toHaveProperty('reason', 'no_changes');
  expect(audit?.invariantViolation).toBe(true);
});

test('durable stop intent prevents an empty-diff hold before task cancellation settles', async () => {
  const receipt = await emptyDiffReceipt();
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,actor,cause,createdAt) VALUES (1,'system','theme_stop_execution_requested',?)",
    new Date(),
  );
  await expect(
    blockReviewedEmptyDiff(db as unknown as PostgresClient, receipt, 'no_changes'),
  ).rejects.toThrow('stop not resumed');
  expect(
    await db.task.findUnique({ where: { id: 1 }, select: { status: true, updatedAt: true } }),
  ).toEqual({ status: 'in-progress', updatedAt: receipt.evaluatedUpdatedAt });
  expect(await db.workflowTransition.count({ where: { cause: 'verify_no_changes' } })).toBe(0);
});

test('a new execution invalidates the old empty-diff hold', async () => {
  const receipt = await emptyDiffReceipt();
  await db.$executeRawUnsafe('INSERT INTO DeveloperModeConfig (id, taskId) VALUES (1,1)');
  await db.$executeRawUnsafe('INSERT INTO AgentSession (id, configId) VALUES (1,1)');
  await db.$executeRawUnsafe(
    "INSERT INTO AgentExecution (id, sessionId, status, startedAt) VALUES (1,1,'running',?)",
    new Date(),
  );
  await expect(
    blockReviewedEmptyDiff(db as unknown as PostgresClient, receipt, 'no_changes'),
  ).rejects.toThrow('execution superseded');
  expect(await db.workflowTransition.count({ where: { cause: 'verify_no_changes' } })).toBe(0);
});

test('a jury cost row recorded after the receipt does not supersede it', async () => {
  // The adversarial review runs between the completion review (receipt) and
  // commit/PR, and records its spend as an AgentExecution under the task's
  // session (review-cost-record.ts). That row is not a new execution.
  const receipt = await emptyDiffReceipt();
  await db.$executeRawUnsafe('INSERT INTO DeveloperModeConfig (id, taskId) VALUES (1,1)');
  await db.$executeRawUnsafe('INSERT INTO AgentSession (id, configId) VALUES (1,1)');
  await db.$executeRawUnsafe(
    "INSERT INTO AgentExecution (id, sessionId, command, status, startedAt) VALUES (1,1,'adversarial-review','completed',?)",
    new Date(),
  );
  await assertReviewedTaskCurrent(db as unknown as PostgresClient, receipt);
  await blockReviewedEmptyDiff(db as unknown as PostgresClient, receipt, 'no_changes');
  expect(await db.workflowTransition.count({ where: { cause: 'verify_no_changes' } })).toBe(1);
});

test('preflight admission reads current evidence without advancing or auditing completion', async () => {
  const receipt = await emptyDiffReceipt();
  const before = await db.workflowTransition.count();
  await assertReviewedTaskCurrent(db as unknown as PostgresClient, receipt);
  expect(await db.workflowTransition.count()).toBe(before);
  expect(
    await db.task.findUnique({ where: { id: 1 }, select: { status: true, updatedAt: true } }),
  ).toEqual({ status: 'in-progress', updatedAt: receipt.evaluatedUpdatedAt });
});

test('preflight admission classifies a stale task snapshot as a held state guard, not a crash (#1041)', async () => {
  const receipt = await emptyDiffReceipt();
  await db.$executeRawUnsafe(
    'UPDATE Task SET updatedAt = ? WHERE id = 1',
    new Date(receipt.evaluatedUpdatedAt.getTime() + 1000),
  );
  const err: unknown = await assertReviewedTaskCurrent(
    db as unknown as PostgresClient,
    receipt,
  ).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RequirementReplanHeldError);
  expect((err as Error).message).toContain('stale_task');
});

test('preflight admission refuses durable stop before external work', async () => {
  const receipt = await emptyDiffReceipt();
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,actor,cause,createdAt) VALUES (1,'system','theme_stop_execution_requested',?)",
    new Date(),
  );
  await expect(assertReviewedTaskCurrent(db as unknown as PostgresClient, receipt)).rejects.toThrow(
    'stop_not_resumed',
  );
});

test('reviewed replan dispatches a planner and preserves the approval gate', async () => {
  expect((await commit()).committed).toBe(true);
  expect(
    await reviewedReplanTransition(db as unknown as PostgresClient, 1, 'research_done'),
  ).toEqual({
    role: 'planner',
    outputFile: 'plan',
    nextStatus: 'plan_created',
  });
  expect(
    await reviewedReplanTransition(db as unknown as PostgresClient, 1, 'plan_created'),
  ).toBeNull();
  expect(
    await reviewedReplanTransition(db as unknown as PostgresClient, 1, 'plan_approved'),
  ).toEqual({
    role: 'implementer',
    outputFile: null,
    nextStatus: 'in_progress',
  });
});
