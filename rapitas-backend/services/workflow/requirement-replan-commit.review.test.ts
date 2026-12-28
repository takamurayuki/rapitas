/**
 * requirement-replan-commit.review.test
 *
 * The server review entry point and the replan limits.
 * Split from the test file for the file-size limit (task 1669).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  db,
  now,
  digest,
  snapshot,
  review,
  commit,
  setupReplanDb,
  teardownReplanDb,
} from './requirement-replan-commit.fixture';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { attemptRequirementReplan } from './requirement-replan-service';

beforeEach(setupReplanDb);
afterEach(teardownReplanDb);

test('server entry point reviews the stored source and commits the verdict', async () => {
  const result = await attemptRequirementReplan(
    db as unknown as PostgresClient,
    1,
    async (source) => {
      expect(source).toEqual({
        ...snapshot,
        planPolicy: { mode: 'comprehensive', includePlan: true },
      });
      return review;
    },
  );
  expect(result.committed).toBe(true);
});

test('unknown review keeps task and artifacts unchanged and is carried as an inconclusive receipt', async () => {
  // NOTE (2026-09-13, task 901): an undecidable verdict used to park the task
  // as blocked and withhold the receipt, which deadlocked every later verify
  // save (`not_reviewable`). It now flows on as "no mismatch established" —
  // the ordinary verify gates remain the arbiters — with the reviewer's
  // explanation preserved on the receipt and the claim.
  const artifacts = await db.$queryRawUnsafe('SELECT * FROM WorkflowFile ORDER BY id');
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => ({
    ...review,
    verdict: { kind: 'unknown', reason: 'UI and cost comparison evidence is missing' },
  }));
  expect(result.committed).toBe(false);
  expect(result.reason).toBe('no_mismatch');
  expect(result.completionReceipt?.review.verdict).toEqual({
    kind: 'no_mismatch',
    reason: 'review_inconclusive: UI and cost comparison evidence is missing',
  });
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'in-progress',
  });
  expect(await db.$queryRawUnsafe('SELECT * FROM WorkflowFile ORDER BY id')).toEqual(artifacts);
  expect(await db.$queryRawUnsafe('SELECT * FROM WorkflowTransition')).toEqual([]);
});

test('a concurrent healthy evaluation is not mistaken for a crash and does not stop the task', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const first = attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => {
    entered();
    await gate;
    return { ...review, verdict: { kind: 'no_mismatch' as const, reason: 'matches' } };
  });
  await started;
  const duplicate = await attemptRequirementReplan(db as unknown as PostgresClient, 1);
  expect(duplicate).toEqual({ committed: false, reason: 'review_in_progress' });
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'in-progress',
  });
  release();
  await first;
});

test('requirement edited during independent review is never replaced by an old verdict', async () => {
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => {
    await db.$executeRawUnsafe('UPDATE Task SET acceptanceCriteria = \'["new requirement"]\'');
    return review;
  });
  expect(result).toEqual({ committed: false, reason: 'stale_snapshot' });
  expect(await db.workflowTransition.count()).toBe(0);
});

test('stop during independent review prevents the replan commit', async () => {
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => {
    await db.$executeRawUnsafe("UPDATE Task SET status = 'todo'");
    return review;
  });
  expect(result).toEqual({ committed: false, reason: 'protected_task_status' });
  expect(await db.workflowTransition.count()).toBe(0);
});

test('unrelated user history after stop does not authorize replan', async () => {
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,actor,cause,createdAt) VALUES (1,'user','auto_run_stop_revert',?)",
    now,
  );
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,actor,cause,createdAt) VALUES (1,'user','task_description_updated',?)",
    new Date(now.getTime() + 1000),
  );
  expect(await commit()).toEqual({ committed: false, reason: 'stop_not_resumed' });
  expect(await db.workflowTransition.count()).toBe(2);
});

test('no-mismatch verdict cannot refer to requirements changed during review', async () => {
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => {
    await db.$executeRawUnsafe('UPDATE Task SET acceptanceCriteria = \'["new criterion"]\'');
    return { ...review, verdict: { kind: 'no_mismatch', reason: 'old snapshot only' } };
  });
  expect(result).toEqual({ committed: false, reason: 'stale_snapshot' });
});

test('no-mismatch review cannot pass a cancellation that leaves the task timestamp unchanged', async () => {
  await db.$executeRawUnsafe('INSERT INTO DeveloperModeConfig (id, taskId) VALUES (1,1)');
  await db.$executeRawUnsafe('INSERT INTO AgentSession (id, configId) VALUES (1,1)');
  await db.$executeRawUnsafe(
    "INSERT INTO AgentExecution (id, sessionId, status, startedAt) VALUES (1,1,'running',?)",
    now,
  );
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => {
    await db.$executeRawUnsafe("UPDATE AgentExecution SET status = 'cancelled' WHERE id = 1");
    return { ...review, verdict: { kind: 'no_mismatch', reason: 'requirements match' } };
  });
  expect(result).toEqual({ committed: false, reason: 'execution_stopped' });
  expect(await db.workflowTransition.count()).toBe(0);
});

test('two replans within the 60-minute window block before a third replan attempt (task 956)', async () => {
  for (let i = 0; i < 2; i++) {
    await db.$executeRawUnsafe(
      "INSERT INTO WorkflowTransition (taskId,fromStatus,toStatus,actor,cause) VALUES (1,'plan_approved','research_done','system','requirement_evidence_replan')",
    );
  }
  // Absolute budget (priorReplans>=3) is NOT exhausted yet — only the
  // window-local guard (2 replans within 60 minutes) is.
  expect(await commit()).toEqual({ committed: false, reason: 'budget_exhausted' });
  expect(
    await db.workflowTransition.count({ where: { cause: 'requirement_replan_budget_exhausted' } }),
  ).toBe(1);
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'blocked',
  });
});

test('the first replan in the window is committed (normal repair cycle)', async () => {
  expect((await commit()).committed).toBe(true);
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'in-progress',
  });
});

// Task 1198 / #1195: the prior-rows read excludes the replan being decided, so
// one prior replan means the pending one is the 2nd in the window — it must be
// refused before a 3rd phase_completed:implementer can fire.
test('a 2nd replan within the window is blocked when only one prior replan exists (task 1198)', async () => {
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,fromStatus,toStatus,actor,cause) VALUES (1,'plan_approved','research_done','system','requirement_evidence_replan')",
  );
  expect(await commit()).toEqual({ committed: false, reason: 'budget_exhausted' });
  expect(
    await db.workflowTransition.count({ where: { cause: 'requirement_replan_budget_exhausted' } }),
  ).toBe(1);
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'blocked',
  });
});

test('a matching review after three replans does not require a fourth attempt', async () => {
  for (let i = 0; i < 3; i++) {
    await db.$executeRawUnsafe(
      "INSERT INTO WorkflowTransition (taskId,fromStatus,toStatus,actor,cause) VALUES (1,'plan_approved','research_done','system','requirement_evidence_replan')",
    );
  }
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => ({
    ...review,
    verdict: { kind: 'no_mismatch', reason: 'requirements match' },
  }));
  expect(result).toMatchObject({ committed: false, reason: 'no_mismatch' });
  expect(result.completionReceipt?.review.snapshotDigest).toBe(digest);
  expect(await db.workflowTransition.count()).toBe(3);
});

test('durable stop intent blocks review admission before process cancellation finishes', async () => {
  await db.$executeRawUnsafe('INSERT INTO DeveloperModeConfig (id, taskId) VALUES (1,1)');
  await db.$executeRawUnsafe('INSERT INTO AgentSession (id, configId) VALUES (1,1)');
  await db.$executeRawUnsafe(
    "INSERT INTO AgentExecution (id, sessionId, status, startedAt) VALUES (1,1,'running',?)",
    now,
  );
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,actor,cause,createdAt) VALUES (1,'system','theme_stop_execution_requested',?)",
    new Date(now.getTime() + 1000),
  );
  expect(await commit()).toEqual({ committed: false, reason: 'stop_not_resumed' });
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => ({
    ...review,
    verdict: { kind: 'no_mismatch', reason: 'requirements match' },
  }));
  expect(result).toEqual({ committed: false, reason: 'stop_not_resumed' });
  expect(await db.workflowTransition.count()).toBe(1);
});

// Task 2357: the same requirement (source and full text) is replanned once per task. Prior rows
// are placed outside the 60-minute window so only the requirement match can stop the replan.
const twoHoursAgo = () => new Date(Date.now() - 2 * 60 * 60 * 1000);
const evidence = review.verdict.kind === 'mismatch' ? review.verdict.evidence : null;

async function insertOldReplan(metadata: string) {
  await db.$executeRawUnsafe(
    "INSERT INTO WorkflowTransition (taskId,fromStatus,toStatus,actor,cause,metadata,createdAt) VALUES (1,'plan_approved','research_done','system','requirement_evidence_replan',?,?)",
    metadata,
    twoHoursAgo(),
  );
}

async function expectBlockedOnce() {
  expect(
    await db.workflowTransition.count({ where: { cause: 'requirement_replan_budget_exhausted' } }),
  ).toBe(1);
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'blocked',
  });
}

test('a requirement already replanned over an hour ago is not replanned again', async () => {
  expect((await commit()).committed).toBe(true);
  await db.$executeRawUnsafe(
    "UPDATE Task SET workflowStatus = 'plan_approved', updatedAt = ?",
    now,
  );
  await db.$executeRawUnsafe('UPDATE WorkflowTransition SET createdAt = ?', twoHoursAgo());
  expect(await commit()).toEqual({ committed: false, reason: 'budget_exhausted' });
  await expectBlockedOnce();
});

test('the review entry point blocks a repeat of the same source and text', async () => {
  await insertOldReplan(
    JSON.stringify({ evidence: { ...evidence, criterionSource: 'acceptanceCriteria' } }),
  );
  const result = await attemptRequirementReplan(
    db as unknown as PostgresClient,
    1,
    async () => review,
  );
  expect(result).toEqual({ committed: false, reason: 'budget_exhausted' });
  await expectBlockedOnce();
});

test.each([
  ['another text', JSON.stringify({ evidence: { ...evidence, criterion: '別の要件' } })],
  [
    'the same text from another source',
    JSON.stringify({ evidence: { ...evidence, criterionSource: 'description' } }),
  ],
  ['no evidence', '{}'],
  ['a JSON null', 'null'],
  ['broken JSON', '{'],
])('a different or unreadable prior requirement does not block the replan: %s', async (_, row) => {
  await insertOldReplan(row);
  expect((await commit()).committed).toBe(true);
});

test('same-requirement history does not stop a matching review', async () => {
  await insertOldReplan(JSON.stringify({ evidence }));
  const result = await attemptRequirementReplan(db as unknown as PostgresClient, 1, async () => ({
    ...review,
    verdict: { kind: 'no_mismatch', reason: 'requirements match' },
  }));
  expect(result).toMatchObject({ committed: false, reason: 'no_mismatch' });
  expect(await db.task.findUnique({ where: { id: 1 }, select: { status: true } })).toEqual({
    status: 'in-progress',
  });
  expect(await db.workflowTransition.count()).toBe(1);
});
