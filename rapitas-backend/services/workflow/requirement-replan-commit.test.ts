import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  db,
  now,
  snapshot,
  digest,
  commit,
  setupReplanDb,
  teardownReplanDb,
} from './requirement-replan-commit.fixture';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { buildRequirementReplanContext } from './requirement-replan-context';
import { requirementReplannedSince } from './requirement-replan-guard';

beforeEach(setupReplanDb);
afterEach(teardownReplanDb);

test('commits state and audit while preserving criteria and both artifacts', async () => {
  expect((await commit()).committed).toBe(true);
  const rows = await db.$queryRawUnsafe<
    Array<{ workflowStatus: string; acceptanceCriteria: string }>
  >('SELECT workflowStatus, acceptanceCriteria FROM Task');
  expect(rows[0].workflowStatus).toBe('research_done');
  expect(JSON.parse(rows[0].acceptanceCriteria)).toEqual(snapshot.acceptanceCriteria);
  expect(await db.workflowTransition.count()).toBe(1);
  expect(await db.workflowFile.count()).toBe(2);
});

test('persists the exact replan generation for guarded continuation', async () => {
  expect((await commit()).committed).toBe(true);
  const task = await db.task.findUniqueOrThrow({
    where: { id: 1 },
    select: { updatedAt: true, workflowStatus: true },
  });
  const audit = await db.workflowTransition.findFirstOrThrow({ select: { metadata: true } });
  expect(JSON.parse(audit.metadata).resumeReceipt).toEqual({
    updatedAt: task.updatedAt.toISOString(),
    workflowStatus: 'research_done',
    executionId: null,
  });
  expect(task.updatedAt.getTime()).toBeGreaterThan(now.getTime());
});

test('audit insert failure rolls back the task update in real SQLite', async () => {
  await db.$executeRawUnsafe(
    "CREATE TRIGGER reject_audit BEFORE INSERT ON WorkflowTransition BEGIN SELECT RAISE(ABORT, 'test audit failure'); END",
  );
  await expect(commit()).rejects.toThrow();
  const rows = await db.$queryRawUnsafe<Array<{ workflowStatus: string }>>(
    'SELECT workflowStatus FROM Task',
  );
  expect(rows[0].workflowStatus).toBe('plan_approved');
  expect(await db.workflowTransition.count()).toBe(0);
});

test('two concurrent requests consume at most one attempt', async () => {
  const results = await Promise.all([commit(), commit()]);
  expect(results.filter((r) => r.committed)).toHaveLength(1);
  expect(await db.workflowTransition.count()).toBe(1);
});

test('completed task cannot be reopened by an earlier review', async () => {
  await db.$executeRawUnsafe("UPDATE Task SET status = 'done', workflowStatus = 'completed'");
  expect(await commit()).toEqual({ committed: false, reason: 'protected_task_status' });
  expect(await db.workflowTransition.count()).toBe(0);
});

test('cancelled execution blocks replan even when task status remains in progress', async () => {
  await db.$executeRawUnsafe('INSERT INTO DeveloperModeConfig (id, taskId) VALUES (1,1)');
  await db.$executeRawUnsafe('INSERT INTO AgentSession (id, configId) VALUES (1,1)');
  await db.$executeRawUnsafe(
    "INSERT INTO AgentExecution (id, sessionId, status, startedAt) VALUES (1,1,'cancelled',?)",
    now,
  );
  expect(await commit()).toEqual({ committed: false, reason: 'execution_stopped' });
  expect(await db.workflowTransition.count()).toBe(0);
});

test('artifact change invalidates evidence even without task timestamp change', async () => {
  await db.$executeRawUnsafe(
    "UPDATE WorkflowFile SET content = 'replacement plan' WHERE fileType = 'plan'",
  );
  expect((await commit()).committed).toBe(false);
  expect(await db.workflowTransition.count()).toBe(0);
});

test('three persisted attempts prevent another replan and block the task once (task 956)', async () => {
  for (let i = 0; i < 3; i++) {
    await db.$executeRawUnsafe(
      "INSERT INTO WorkflowTransition (taskId,fromStatus,toStatus,actor,cause) VALUES (1,'plan_approved','research_done','system','requirement_evidence_replan')",
    );
  }
  expect(await commit()).toEqual({ committed: false, reason: 'budget_exhausted' });
  // A durable audit row + blocked status now accompany budget_exhausted, so a
  // human sees the same task state whichever of the two budgets tripped it.
  expect(await db.workflowTransition.count()).toBe(4);
  expect(
    await db.workflowTransition.count({ where: { cause: 'requirement_replan_budget_exhausted' } }),
  ).toBe(1);
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'blocked',
  });
});

test('committed evidence reaches the replacement planner without truncating requirements', async () => {
  await commit();
  const context = await buildRequirementReplanContext(db as unknown as PostgresClient, 1, 'ja');
  expect(context).toContain(snapshot.acceptanceCriteria[0]);
  expect(context).toContain(snapshot.plan);
  expect(context).toContain(snapshot.verify);
  expect(context).toContain(digest);
  await db.$executeRawUnsafe("UPDATE Task SET workflowStatus = 'plan_approved'");
  expect(await buildRequirementReplanContext(db as unknown as PostgresClient, 1, 'ja')).toBe('');
});

test('damaged committed evidence fails planning closed', async () => {
  await commit();
  await db.$executeRawUnsafe("UPDATE WorkflowTransition SET metadata = '{}'");
  await expect(
    buildRequirementReplanContext(db as unknown as PostgresClient, 1, 'en'),
  ).rejects.toThrow('Invalid requirement replan audit');
});

test('replan invalidates older phase output but not a later replacement phase', async () => {
  const client = db as unknown as PostgresClient;
  expect(await requirementReplannedSince(client, 1, now)).toBe(false);
  await commit();
  expect(await requirementReplannedSince(client, 1, now)).toBe(true);
  expect(await requirementReplannedSince(client, 2, now)).toBe(false);
  expect(await requirementReplannedSince(client, 1, new Date(Date.now() + 60000))).toBe(false);
});

test('a human plan-revision request supersedes phases that began before it (task 901)', async () => {
  const client = db as unknown as PostgresClient;
  expect(await requirementReplannedSince(client, 1, now)).toBe(false);
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId, fromStatus, toStatus, actor, cause, createdAt) VALUES (1, 'in_progress', 'research_done', 'user', 'plan_revision_requested', ?)",
    new Date(now.getTime() + 1000),
  );
  expect(await requirementReplannedSince(client, 1, now)).toBe(true);
  expect(await requirementReplannedSince(client, 1, new Date(now.getTime() + 2000))).toBe(false);
});
