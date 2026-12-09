/**
 * review-hold-state.test
 *
 * Task 1687 d2 on a real SQLite database: a hold written while a verify.md is
 * under review stays at in_progress; overriding it is the one way it reaches
 * verify_done (recorded as verify_review_override_advanced, never as
 * verify_review_admitted). Old holds at verify_done keep working unchanged,
 * and nothing is ever demoted from verify_done to in_progress.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

let dir: string;
let db: PrismaClient;
const prisma = new Proxy({} as PrismaClient, { get: (_t, key) => Reflect.get(db, key) });
mock.module('../../config/database', () => ({ prisma }));
mock.module('../memory/timeline', () => ({ appendEvent: async () => ({ id: 1 }) }));
mock.module('./transition-recorder', () => ({
  recordTransition: async (t: {
    taskId: number;
    fromStatus: string;
    toStatus: string;
    actor?: string;
    cause: string;
    metadata?: unknown;
  }) => {
    await db.workflowTransition.create({
      data: {
        taskId: t.taskId,
        fromStatus: t.fromStatus,
        toStatus: t.toStatus,
        actor: t.actor ?? 'system',
        cause: t.cause,
        phase: 'verify',
        metadata: JSON.stringify(t.metadata ?? {}),
      },
    });
  },
}));

const { holdForHumanReview, readReviewHold, clearReviewHold } = await import('./review-hold');

const TASK = 77;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rapitas-review-hold-state-'));
  db = new PrismaClient({
    datasources: { db: { url: `file:${join(dir, 'test.db').replaceAll('\\', '/')}` } },
  });
  for (const sql of [
    'CREATE TABLE Task (workspaceId INTEGER, id INTEGER PRIMARY KEY, goals TEXT, constraints TEXT, acceptanceCriteria TEXT, status TEXT, workflowStatus TEXT, haltReason TEXT, haltedAt DATETIME, resumeCondition TEXT, updatedAt DATETIME)',
    'CREATE TABLE WorkflowTransition (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER, fromStatus TEXT, toStatus TEXT, actor TEXT, cause TEXT, phase TEXT, executionId INTEGER, sessionId INTEGER, metadata TEXT DEFAULT "{}", invariantViolation BOOLEAN DEFAULT 0, invariantMessage TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
  ])
    await db.$executeRawUnsafe(sql);
});
afterEach(async () => {
  await db.$disconnect();
  await rm(dir, { recursive: true, force: true });
});

async function seed(workflowStatus: string) {
  await db.$executeRawUnsafe(
    "INSERT INTO Task (id, goals, constraints, acceptanceCriteria, status, workflowStatus, updatedAt) VALUES (?, '[]', '[]', '[\"a\"]', 'in-progress', ?, ?)",
    TASK,
    workflowStatus,
    new Date('2026-12-01T00:00:00Z'),
  );
}
const hold = (fromStatus: string) =>
  holdForHumanReview({
    taskId: TASK,
    fromStatus,
    reason: 'unresolved_dispute',
    detail: '判定できない',
    findings: [],
    source: 'http_save',
  });
const live = () =>
  db.task.findUnique({ where: { id: TASK }, select: { workflowStatus: true, haltReason: true } });
const causes = async (cause: string) =>
  (await db.workflowTransition.findMany({ where: { taskId: TASK, cause } })).length;

describe('review hold at the evaluated status (task 1687)', () => {
  test('an override of an in_progress hold advances to verify_done, recorded apart from a pass', async () => {
    await seed('in_progress');
    expect(await hold('in_progress')).toBe('held');
    expect(await live()).toEqual({
      workflowStatus: 'in_progress',
      haltReason: 'awaiting_review_decision',
    });
    const read = await readReviewHold(TASK);
    expect(read?.heldAt).toBe('in_progress');

    expect(
      await clearReviewHold({ taskId: TASK, action: 'override', resolvedBy: 'u', hold: read! }),
    ).toBe(true);
    expect(await live()).toEqual({ workflowStatus: 'verify_done', haltReason: null });
    expect(await causes('verify_review_override_advanced')).toBe(1);
    expect(await causes('verify_review_admitted')).toBe(0);
    expect(await causes('adversarial_review_hold_resolved')).toBe(1);
  });

  test('an old hold at verify_done is overridden without a second advance record', async () => {
    await seed('verify_done');
    expect(await hold('verify_done')).toBe('held');
    const read = await readReviewHold(TASK);
    expect(read?.heldAt).toBe('verify_done');
    expect(
      await clearReviewHold({ taskId: TASK, action: 'override', resolvedBy: 'u', hold: read! }),
    ).toBe(true);
    expect(await live()).toEqual({ workflowStatus: 'verify_done', haltReason: null });
    expect(await causes('verify_review_override_advanced')).toBe(0);
  });

  test('a hold evaluated at verify_done stays there — never demoted to in_progress', async () => {
    await seed('verify_done');
    await hold('verify_done');
    expect((await live())?.workflowStatus).toBe('verify_done');
    const t = await db.workflowTransition.findFirst({
      where: { taskId: TASK, cause: 'adversarial_review_awaiting_human' },
    });
    expect(t).toMatchObject({ fromStatus: 'verify_done', toStatus: 'verify_done' });
  });

  test('accepting an in_progress hold clears it without advancing', async () => {
    await seed('in_progress');
    await hold('in_progress');
    const read = (await readReviewHold(TASK))!;
    expect(
      await clearReviewHold({ taskId: TASK, action: 'accept', resolvedBy: 'u', hold: read }),
    ).toBe(true);
    expect(await live()).toEqual({ workflowStatus: 'in_progress', haltReason: null });
    expect(await causes('verify_review_override_advanced')).toBe(0);
  });

  test('two concurrent overrides: exactly one clears and advances', async () => {
    await seed('in_progress');
    await hold('in_progress');
    const read = (await readReviewHold(TASK))!;
    const results = await Promise.all([
      clearReviewHold({ taskId: TASK, action: 'override', resolvedBy: 'a', hold: read }),
      clearReviewHold({ taskId: TASK, action: 'override', resolvedBy: 'b', hold: read }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await causes('verify_review_override_advanced')).toBe(1);
  });

  test.each(['in_progress', 'verify_done'])(
    '解消記録を書けなければ解除しない（%s）',
    async (status) => {
      await seed(status);
      await hold(status);
      const read = (await readReviewHold(TASK))!;
      await db.$executeRawUnsafe(
        "CREATE TRIGGER no_resolution BEFORE INSERT ON WorkflowTransition WHEN NEW.cause = 'adversarial_review_hold_resolved' BEGIN SELECT RAISE(ABORT, 'down'); END",
      );
      expect(
        await clearReviewHold({ taskId: TASK, action: 'override', resolvedBy: 'u', hold: read }),
      ).toBe(false);
      expect(await live()).toEqual({
        workflowStatus: status,
        haltReason: 'awaiting_review_decision',
      });
      expect(await causes('verify_review_override_advanced')).toBe(0);
    },
  );

  test('a hold that moved on (status changed) is not cleared', async () => {
    await seed('in_progress');
    await hold('in_progress');
    const read = (await readReviewHold(TASK))!;
    await db.$executeRawUnsafe(
      "UPDATE Task SET workflowStatus = 'plan_approved' WHERE id = ?",
      TASK,
    );
    expect(
      await clearReviewHold({ taskId: TASK, action: 'override', resolvedBy: 'u', hold: read }),
    ).toBe(false);
    expect(await causes('verify_review_override_advanced')).toBe(0);
  });
});
