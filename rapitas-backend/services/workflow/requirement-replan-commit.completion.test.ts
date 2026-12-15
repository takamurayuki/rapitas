/**
 * requirement-replan-commit.completion.test
 *
 * Reviewed completion and its receipt guards.
 * Split from the test file for the file-size limit (task 1669).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  db,
  now,
  review,
  commit,
  setupReplanDb,
  teardownReplanDb,
  prepareCompletion,
} from './requirement-replan-commit.fixture';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { completeReviewedTask, advanceReviewedVerify } from './requirement-replan-commit';
import { attemptRequirementReplan } from './requirement-replan-service';

beforeEach(setupReplanDb);
afterEach(teardownReplanDb);

test('completion commits state and audit once for concurrent callers', async () => {
  const complete = await prepareCompletion();
  const results = await Promise.all([complete(), complete()]);
  expect(results.filter((r) => r.committed)).toHaveLength(1);
  expect(
    await db.task.findUnique({ where: { id: 1 }, select: { status: true, workflowStatus: true } }),
  ).toEqual({ status: 'done', workflowStatus: 'completed' });
  expect(await db.workflowTransition.count({ where: { cause: 'verify_passed' } })).toBe(1);
});

test('completion audit failure rolls back the completed state', async () => {
  const complete = await prepareCompletion();
  await db.$executeRawUnsafe(
    "CREATE TRIGGER reject_completion BEFORE INSERT ON WorkflowTransition BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
  );
  await expect(complete()).rejects.toThrow();
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'in-progress',
  });
});

test('replan committed after review prevents old completion', async () => {
  const complete = await prepareCompletion();
  expect((await commit()).committed).toBe(true);
  expect((await complete()).committed).toBe(false);
  expect(await db.workflowTransition.count({ where: { cause: 'verify_passed' } })).toBe(0);
});

test('stop intent arriving after review prevents completion without a task timestamp change', async () => {
  const complete = await prepareCompletion();
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,actor,cause,createdAt) VALUES (1,'system','theme_stop_execution_requested',?)",
    now,
  );
  expect(await complete()).toEqual({ committed: false, reason: 'stop_not_resumed' });
});

test('new open subtask prevents parent completion', async () => {
  const complete = await prepareCompletion();
  await db.$executeRawUnsafe("INSERT INTO Task (id,parentId,status) VALUES (2,1,'todo')");
  expect(await complete()).toEqual({ committed: false, reason: 'open_subtasks' });
});

test('a new execution after review invalidates the completion receipt', async () => {
  const complete = await prepareCompletion();
  await db.$executeRawUnsafe('INSERT INTO DeveloperModeConfig (id, taskId) VALUES (1,1)');
  await db.$executeRawUnsafe('INSERT INTO AgentSession (id, configId) VALUES (1,1)');
  await db.$executeRawUnsafe(
    "INSERT INTO AgentExecution (id, sessionId, status, startedAt) VALUES (1,1,'running',?)",
    now,
  );
  expect(await complete()).toEqual({ committed: false, reason: 'execution_superseded' });
});

test('own verify transition renews the receipt and permits later atomic completion', async () => {
  await prepareCompletion();
  const client = db as unknown as PostgresClient;
  const reviewed = await attemptRequirementReplan(client, 1, async () => ({
    ...review,
    verdict: { kind: 'no_mismatch', reason: 'requirements match' },
  }));
  const renewed = await advanceReviewedVerify(client, reviewed.completionReceipt!);
  expect(renewed.evaluatedUpdatedAt.getTime()).toBeGreaterThan(now.getTime());
  expect(
    await db.task.findUnique({ where: { id: 1 }, select: { status: true, workflowStatus: true } }),
  ).toEqual({ status: 'in-progress', workflowStatus: 'verify_done' });
  expect((await completeReviewedTask(client, renewed, { cause: 'verify_passed' })).committed).toBe(
    true,
  );
  expect(await db.workflowTransition.count()).toBe(2);
});

test('a concurrent edit cannot be blessed by renewing a verify receipt', async () => {
  await prepareCompletion();
  const client = db as unknown as PostgresClient;
  const reviewed = await attemptRequirementReplan(client, 1, async () => ({
    ...review,
    verdict: { kind: 'no_mismatch', reason: 'requirements match' },
  }));
  await db.$executeRawUnsafe("UPDATE Task SET description = 'new instructions'");
  await expect(advanceReviewedVerify(client, reviewed.completionReceipt!)).rejects.toThrow(
    'stale_snapshot',
  );
  expect(await db.workflowTransition.count()).toBe(0);
});
