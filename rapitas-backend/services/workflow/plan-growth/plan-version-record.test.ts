/**
 * plan-version-record.test
 *
 * Integration test on a real SQLite database: every plan.md save that goes
 * through writeWorkflowFile records one version of the plan's size (task 1613),
 * whatever the task's state, and an identical re-save adds no version.
 *
 * NOTE: The timeline is queried by the literal event type and plan-growth is
 * not imported, so on the base commit this file fails on its counts, not on a
 * missing module.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

/** When true, every timelineEvent.create throws (T7). */
let failTimelineCreate = false;
/**
 * When > 0, each timelineEvent.findFirst waits this long after reading (T6), so
 * two unserialised saves would both read the same latest version.
 */
let findFirstDelayMs = 0;
const timelineEvent = new Proxy(db.timelineEvent, {
  get(target, prop, receiver) {
    if (prop === 'findFirst' && findFirstDelayMs > 0) {
      return async (args: Parameters<typeof db.timelineEvent.findFirst>[0]) => {
        const row = await target.findFirst(args);
        await new Promise((r) => setTimeout(r, findFirstDelayMs));
        return row;
      };
    }
    if (prop === 'create' && failTimelineCreate) {
      return async () => {
        throw new Error('timeline down');
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});
const prisma = new Proxy(db, {
  get: (target, prop, receiver) =>
    prop === 'timelineEvent' ? timelineEvent : Reflect.get(target, prop, receiver),
});
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
  createLogger: () => noop,
  logger: noop,
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => process.cwd(),
}));

const legacyDir = mkdtempSync(join(tmpdir(), 'rapitas-plan-legacy-'));
const paths = { ...(await import('../workflow-paths')) };
mock.module('../workflow-paths', () => ({
  ...paths,
  getTaskWorkflowDir: () => legacyDir,
}));

const { writeWorkflowFile, readWorkflowFile } = await import('../workflow-file-utils');
const { readTaskAwaitingCi } = await import('../awaiting-ci-lookup');
const { settleStrandedRetryDrafts } = await import('../blocked-retry-handoff');

afterAll(async () => {
  rmSync(legacyDir, { recursive: true, force: true });
  await dispose();
});

const EVENT = 'plan_version_metrics';

interface RecordedVersion {
  taskId: number;
  version: number;
  sha256: string;
  declaredFileCount: number;
  checklistItemCount: number;
  subsystemCount: number;
  estimatedChangedLines: number | null;
  workflowStatus: string | null;
}

async function versionsOf(taskId: number): Promise<RecordedVersion[]> {
  const rows = await db.timelineEvent.findMany({
    where: { eventType: EVENT, correlationId: `task_${taskId}` },
    orderBy: { id: 'asc' },
  });
  return rows.map((r) => JSON.parse(r.payload) as RecordedVersion);
}

async function seedTask(over: Record<string, unknown> = {}): Promise<number> {
  const task = await db.task.create({
    data: {
      title: '計画の量を記録する',
      status: 'in-progress',
      workflowStatus: 'plan_created',
      ...over,
    },
  });
  return task.id;
}

const PLAN_A = [
  '# 実装計画',
  '',
  '変更行数の見積もり: 約120行',
  '',
  '## 変更予定ファイル',
  '',
  '- `rapitas-backend/services/workflow/a.ts`',
  '- `rapitas-backend/services/workflow/a.test.ts`',
  '- `rapitas-backend/services/reporting/b.ts`',
  '',
  '## 実装チェックリスト',
  '',
  '- [ ] a を作る',
  '- [ ] b を作る',
  '',
].join('\n');

const PLAN_B = [
  '# 実装計画',
  '',
  '## 変更予定ファイル',
  '',
  '- `rapitas-backend/services/workflow/a.ts`',
  '',
  '## 実装チェックリスト',
  '',
  '- [ ] a を作る',
  '',
].join('\n');

describe('plan.md saves record one version per distinct content', () => {
  beforeEach(() => {
    failTimelineCreate = false;
    findFirstDelayMs = 0;
  });

  test('T1: A, A again, then B makes two versions carrying the four measures', async () => {
    const taskId = await seedTask();
    await writeWorkflowFile(taskId, 'plan', PLAN_A);
    await writeWorkflowFile(taskId, 'plan', PLAN_A);
    await writeWorkflowFile(taskId, 'plan', PLAN_B);
    const versions = await versionsOf(taskId);
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    expect(versions[0]).toMatchObject({
      taskId,
      declaredFileCount: 3,
      checklistItemCount: 2,
      subsystemCount: 2,
      estimatedChangedLines: 120,
      workflowStatus: 'plan_created',
    });
    expect(versions[1]).toMatchObject({
      declaredFileCount: 1,
      checklistItemCount: 1,
      subsystemCount: 1,
      estimatedChangedLines: null,
    });
  });

  test('T2: verify_done, completed and blocked tasks are recorded without new transitions', async () => {
    const ids = [
      await seedTask({ workflowStatus: 'verify_done' }),
      await seedTask({ status: 'done', workflowStatus: 'completed' }),
      await seedTask({ status: 'blocked', workflowStatus: 'in_progress' }),
    ];
    const before = await db.workflowTransition.count();
    for (const id of ids) await writeWorkflowFile(id, 'plan', PLAN_A);
    for (const id of ids) expect((await versionsOf(id)).length).toBe(1);
    expect(await db.workflowTransition.count()).toBe(before);
  });

  test('T3: a task waiting for CI is recorded and still reads as waiting', async () => {
    const taskId = await seedTask({ workflowStatus: 'verify_done' });
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'in_progress',
        toStatus: 'verify_done',
        actor: 'system',
        cause: 'verify_awaiting_required_merge',
      },
    });
    expect(await readTaskAwaitingCi(taskId, db)).toBe(true);
    await writeWorkflowFile(taskId, 'plan', PLAN_A);
    expect((await versionsOf(taskId)).length).toBe(1);
    expect(await readTaskAwaitingCi(taskId, db)).toBe(true);
  });

  test('T4: a stranded retry draft is recorded and is still settled', async () => {
    const taskId = await seedTask({ status: 'todo', workflowStatus: 'draft', themeId: null });
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'blocked',
        toStatus: 'draft',
        actor: 'system',
        cause: 'blocked_auto_retry',
        createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      },
    });
    await writeWorkflowFile(taskId, 'plan', PLAN_A);
    expect((await versionsOf(taskId)).length).toBe(1);
    expect(await settleStrandedRetryDrafts(db as never, Date.now())).toBe(1);
  });

  test('T5: importing a legacy on-disk plan.md records a version', async () => {
    const taskId = await seedTask();
    writeFileSync(join(legacyDir, 'plan.md'), PLAN_A, 'utf-8');
    try {
      expect(await readWorkflowFile(taskId, 'plan')).toBe(PLAN_A);
    } finally {
      rmSync(join(legacyDir, 'plan.md'), { force: true });
    }
    expect((await versionsOf(taskId)).length).toBe(1);
  });

  test('T6: concurrent saves get distinct versions and the last one matches the live row', async () => {
    const taskId = await seedTask();
    findFirstDelayMs = 50;
    await Promise.all([
      writeWorkflowFile(taskId, 'plan', PLAN_A),
      writeWorkflowFile(taskId, 'plan', PLAN_B),
    ]);
    const versions = await versionsOf(taskId);
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    const live = await db.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'plan' } },
    });
    expect(versions[1].sha256).toBe(live?.sha256 ?? '');
  });

  test('T7: a failing timeline write never fails the save', async () => {
    const taskId = await seedTask();
    failTimelineCreate = true;
    expect(await writeWorkflowFile(taskId, 'plan', PLAN_A)).toBe(PLAN_A);
    failTimelineCreate = false;
    const live = await db.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'plan' } },
    });
    expect(live?.content).toBe(PLAN_A);
    expect((await versionsOf(taskId)).length).toBe(0);
  });

  test('non-plan saves record nothing', async () => {
    const taskId = await seedTask();
    await writeWorkflowFile(taskId, 'research', '# 調査レポート\n\n本文');
    expect((await versionsOf(taskId)).length).toBe(0);
  });
});
