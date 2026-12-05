/** CI 修正の割り込みによる保留と再開の通知を、実 SQLite と実際の保留・再開の関数で確認する。 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-ci-notify-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});
const cycleEvents: string[] = [];

mock.module('../../../../../config/database', () => ({ prisma: db }));
const config = await import('../../../../../config');
mock.module('../../../../../config', () => ({ ...config, prisma: db }));
mock.module('../../../../observability', () => ({
  logCycleEvent: (name: string) => cycleEvents.push(name),
}));
const restartWait = await import('../../../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));

const { WorkflowQueueService } = await import('../../../workflow-queue');
const { enqueueAutoRunCiRepair } = await import('../ci-repair-admission');
const { observeResumeDispatch, resumedPhase } = await import('../ci-repair-handoff');
const { parkAtPhaseBoundary, reportPhaseBoundary, logRepairAcquisition } =
  await import('../ci-repair-preempt-park');
const queue = WorkflowQueueService.getInstance();

const PARKED = 'auto_run_ci_repair_parked';
const RESUMED = 'auto_run_ci_repair_resumed';

afterAll(async () => {
  await db.$disconnect();
  const actual = realpathSync(dir);
  const temp = realpathSync(tmpdir());
  if (actual.toLowerCase().startsWith(temp.toLowerCase() + '\\') || actual.startsWith(temp + '/'))
    rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  cycleEvents.length = 0;
  queue.setMaxConcurrency(1);
  await db.notification.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
}, 30_000);

async function seed() {
  const { id: themeId } = await db.theme.create({
    data: { name: '通知の検証', workingDirectory: dir },
  });
  const a = await db.task.create({
    data: { themeId, title: '修正 A', status: 'in-progress', workflowStatus: 'verify_done' },
  });
  const b = await db.task.create({
    data: { themeId, title: '実行中 B', status: 'in-progress', workflowStatus: 'research_done' },
  });
  return { themeId, a: a.id, b: b.id };
}

const notifications = (type: string) =>
  db.notification.findMany({ where: { type }, orderBy: { id: 'asc' } });

const metadataOf = (row: { metadata: string | null }) =>
  JSON.parse(row.metadata ?? '{}') as {
    taskId: number;
    i18n: { key: string; params: Record<string, unknown> };
  };

/** 実キューで B を取得し、A の CI 修正を受け付けて段階の切れ目で保留する。 */
async function parkForReal() {
  const fixture = await seed();
  const { themeId, a, b } = fixture;
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: b },
  });
  const waiting = await queue.enqueue({ taskId: b, themeId });
  await queue.dequeue();
  await enqueueAutoRunCiRepair(db as never, a, themeId, 'plan_approved', 1, { attempt: 1 });
  const row = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: waiting.id } });
  const outcome = await db.$transaction((tx) =>
    parkAtPhaseBoundary(
      tx as never,
      { itemId: row.id, claimedAt: row.startedAt },
      b,
      'research_done',
    ),
  );
  expect(outcome?.parked).toBeTruthy();
  return { ...fixture, outcome, parked: outcome!.parked! };
}

/** 再開の取得をした状態の項目を直接作り、実行開始イベントを流せるようにする。 */
async function resumable(options: { transitionId?: number; withRepair?: boolean } = {}) {
  const { themeId, a, b } = await seed();
  const { transitionId = 7, withRepair = true } = options;
  const repair = await db.workflowQueueItem.create({
    data: { themeId, taskId: a, status: 'queued', currentPhase: 'in_progress' },
  });
  if (!withRepair) await db.workflowQueueItem.delete({ where: { id: repair.id } });
  const claimedAt = new Date();
  const item = await db.workflowQueueItem.create({
    data: {
      themeId,
      taskId: b,
      status: 'running',
      currentPhase: 'research_done',
      startedAt: claimedAt,
    },
  });
  const entry = {
    repairItemId: repair.id,
    victimItemId: item.id,
    transitionId,
    requestedAt: claimedAt.toISOString(),
    state: 'resuming' as const,
    phase: 'research_done',
    worktree: null,
  };
  const arm = () =>
    db.workflowQueueItem.update({
      where: { id: item.id },
      data: { result: JSON.stringify({ ciRepairYield: entry }) },
    });
  await arm();
  const start = async (claim = { itemId: item.id, claimedAt }) => {
    const resume: Parameters<typeof observeResumeDispatch>[2] = {
      claim,
      taskId: b,
      themeId,
      entry,
    };
    let listener: ((event: unknown) => void) | undefined;
    observeResumeDispatch(
      db as never,
      {
        addEventListener: (fn: (event: unknown) => void) => (listener = fn),
        removeEventListener: () => {},
      } as never,
      resume,
    );
    resumedPhase.run(resume, () =>
      listener!({ type: 'execution_started', taskId: b, executionId: 1 }),
    );
    await resume.recorded;
  };
  const result = async () =>
    (await db.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } })).result ?? '';
  return { a, b, entry, arm, start, result, claimedAt, itemId: item.id };
}

test('段階の切れ目の保留で、対象タスクを含む通知が1件作られる', async () => {
  const { a, b, outcome } = await parkForReal();
  const reported = reportPhaseBoundary(outcome, 'research_done');
  // サイクルログは通知の完了を待たずに出る。
  expect(cycleEvents).toContain('task.preempted_for_ci_repair');
  await reported;

  const rows = await notifications(PARKED);
  expect(rows).toHaveLength(1);
  expect(rows[0].message).toContain(`#${b}「実行中 B」`);
  expect(rows[0].message).toContain(`#${a}`);
  expect(rows[0].link).toBe(`/tasks/${b}`);
  expect(metadataOf(rows[0])).toMatchObject({
    taskId: b,
    i18n: {
      key: `notification.types.${PARKED}.title`,
      params: { taskId: b, taskLabel: '実行中 B', repairTaskId: a },
    },
  });
}, 30_000);

test('同じ修正の遷移IDは既読の後も重複せず、別の遷移IDは再び通知する', async () => {
  const { parked } = await parkForReal();
  const again = (transitionId: number) =>
    logRepairAcquisition({ result: null, parked: { ...parked, transitionId } });

  await again(parked.transitionId);
  await again(parked.transitionId);
  expect(await notifications(PARKED)).toHaveLength(1);

  await db.notification.updateMany({ data: { isRead: true } });
  await again(parked.transitionId);
  expect(await notifications(PARKED)).toHaveLength(1);

  await db.notification.updateMany({ data: { isRead: false } });
  await again(parked.transitionId + 1);
  expect(await notifications(PARKED)).toHaveLength(2);
}, 30_000);

test('対象のない境界と取得では通知しない', async () => {
  await reportPhaseBoundary(null, 'research_done');
  await logRepairAcquisition({ result: null });
  expect(await db.notification.count()).toBe(0);
});

test('実行開始で再開が確定すると、対象タスクを含む通知が1件作られる', async () => {
  const { a, b, start } = await resumable();
  await start();

  const rows = await notifications(RESUMED);
  expect(rows).toHaveLength(1);
  expect(rows[0].message).toContain(`#${b}「実行中 B」`);
  expect(rows[0].message).toContain(`#${a}`);
  expect(metadataOf(rows[0]).i18n).toMatchObject({
    key: `notification.types.${RESUMED}.title`,
    params: { taskId: b, taskLabel: '実行中 B', repairTaskId: a },
  });
  expect(cycleEvents).toContain('task.resumed_after_ci_repair');
}, 30_000);

test('再開記録の更新が0件なら通知もログも出さない', async () => {
  const { start, itemId, claimedAt } = await resumable();
  await start({ itemId, claimedAt: new Date(claimedAt.getTime() + 1) });
  expect(await notifications(RESUMED)).toHaveLength(0);
  expect(cycleEvents).not.toContain('task.resumed_after_ci_repair');
}, 30_000);

test('再開通知も同じ遷移IDでは増えず、別の遷移IDでは増える', async () => {
  const { entry, arm, start } = await resumable();
  await start();
  await arm();
  await start();
  expect(await notifications(RESUMED)).toHaveLength(1);

  await db.notification.updateMany({ data: { isRead: true } });
  await arm();
  await start();
  expect(await notifications(RESUMED)).toHaveLength(1);

  await db.notification.updateMany({ data: { isRead: false } });
  entry.transitionId += 1;
  await arm();
  await start();
  expect(await notifications(RESUMED)).toHaveLength(2);
}, 30_000);

test('修正のキュー項目がない再開は、番号なしの文面で通知する', async () => {
  const { b, start } = await resumable({ withRepair: false });
  await start();

  const rows = await notifications(RESUMED);
  expect(rows).toHaveLength(1);
  expect(rows[0].message).toContain(`#${b}「実行中 B」`);
  const { i18n } = metadataOf(rows[0]);
  expect(i18n.key).toBe(`notification.types.${RESUMED}_no_repair.title`);
  expect(i18n.params).toEqual({ taskId: b, taskLabel: '実行中 B' });
}, 30_000);

test('通知テーブルが使えなくても、保留と再開は続く', async () => {
  const { outcome } = await parkForReal();
  await db.$executeRaw`ALTER TABLE "Notification" RENAME TO "UnavailableNotification"`;
  try {
    await expect(reportPhaseBoundary(outcome, 'research_done')).resolves.toBeUndefined();
    await db.workflowQueueItem.deleteMany();
    await db.themeAutoRun.deleteMany();
    const { start, result } = await resumable();
    await start();
    expect(await result()).not.toContain('ciRepairYield');
    expect(cycleEvents).toContain('task.resumed_after_ci_repair');
  } finally {
    await db.$executeRaw`ALTER TABLE "UnavailableNotification" RENAME TO "Notification"`;
  }
  expect(await db.notification.count()).toBe(0);
}, 30_000);
