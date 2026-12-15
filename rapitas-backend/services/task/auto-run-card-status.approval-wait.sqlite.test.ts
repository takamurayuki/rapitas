/**
 * auto-run-card-status.approval-wait.sqlite.test
 *
 * Task 1896: a task whose plan waits for a human must read `awaiting_approval` in the
 * `GET /tasks` response, with or without a theme slot. Goes through the route on a REAL SQLite
 * database; every negative case carries a waiting control task so it cannot pass vacuously.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import { buildParkResult } from '../workflow/auto-run/parallel/parked-mark';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1896-approval-card-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

/** Model whose reads throw, to exercise the failure path. */
let brokenModel: string | null = null;
const client = new Proxy(db, {
  get(target, key) {
    if (key === brokenModel) throw new Error('db down');
    return Reflect.get(target, key);
  },
});
const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {}, trace() {} };
mock.module('../../config/database', () => ({
  prisma: client,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
mock.module('../../config', () => ({
  prisma: client,
  createLogger: () => logger,
  logger,
  getProjectRoot: () => dir,
}));

const { taskQueryRoutes } = await import('../../routes/tasks/core/task-query-routes');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let themeId = 0;

beforeEach(async () => {
  brokenModel = null;
  await db.agentExecution.deleteMany();
  await db.agentSession.deleteMany();
  await db.developerModeConfig.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.userSettings.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  themeId = (
    await db.theme.create({ data: { name: 't', isDevelopment: true, workingDirectory: '/repo' } })
  ).id;
});

interface Row {
  id: number;
  autoRunCurrent?: boolean;
  autoRunQueued?: boolean;
  autoRunWaitingForSlot?: boolean;
  autoRunWaitReason?: { kind: string; needsAction: boolean; since: string | null } | null;
  subtasks: Row[];
}

async function list(query = ''): Promise<Row[]> {
  const res = await taskQueryRoutes.handle(new Request(`http://localhost/${query}`));
  expect(res.status).toBe(200);
  const body = (await res.json()) as Row[] | { tasks: Row[] };
  return Array.isArray(body) ? body : body.tasks;
}

const rowOf = (rows: Row[], id: number) => rows.find((r) => r.id === id)!;
const kindOf = (rows: Row[], id: number) => rowOf(rows, id).autoRunWaitReason?.kind ?? null;

function makeTask(data: Record<string, unknown> = {}) {
  return db.task.create({
    data: {
      title: 'task',
      themeId,
      status: 'in-progress',
      workflowStatus: 'plan_created',
      ...data,
    },
  });
}

let clock = 0;
function transition(taskId: number, cause: string, toStatus = 'plan_created') {
  clock += 1000;
  return db.workflowTransition.create({
    data: {
      taskId,
      actor: 'system',
      fromStatus: 'plan_created',
      toStatus,
      cause,
      createdAt: new Date(Date.UTC(2026, 11, 9, 10) + clock),
    },
  });
}

function queueItem(taskId: number, status: string, result: string | null = null) {
  return db.workflowQueueItem.create({ data: { taskId, themeId, status, result } });
}

const approvalMark = () =>
  buildParkResult({
    kind: 'approval',
    peerTaskIds: [],
    peerPrNumbers: [],
    files: [],
    since: '2026-12-09T10:43:05.889Z',
    until: null,
    reason: 'plan waits for approval',
  });

function runningTheme(currentTaskId: number) {
  return db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId },
  });
}

async function startExecution(taskId: number) {
  const config = await db.developerModeConfig.create({ data: { taskId } });
  const session = await db.agentSession.create({ data: { configId: config.id } });
  await db.agentExecution.create({
    data: { sessionId: session.id, command: 'c', status: 'running' },
  });
}

/** A task that certainly waits for approval: the positive control of the negative cases. */
async function waitingControl() {
  const task = await makeTask();
  await transition(task.id, 'plan_growth_hold');
  return task.id;
}

/** Asserts the control waits while `taskId` does not. */
async function expectOnlyControlWaits(controlId: number, taskId: number) {
  const rows = await list();
  expect(kindOf(rows, controlId)).toBe('awaiting_approval');
  expect(kindOf(rows, taskId)).not.toBe('awaiting_approval');
}

/** The 1889 history: two carve-outs, the hold, then the slot handed to another task. */
async function seed1889(status: string) {
  const task = await makeTask({ status });
  await transition(task.id, 'plan_growth_carved_out');
  await transition(task.id, 'plan_growth_carved_out');
  await transition(task.id, 'plan_growth_hold');
  await queueItem(task.id, 'queued', approvalMark());
  const other = await makeTask({ workflowStatus: 'in_progress' });
  await queueItem(other.id, 'running');
  await runningTheme(other.id);
  return task.id;
}

describe('境界の表', () => {
  test('行1: 保留の記録だけで承認待ちになる', async () => {
    const id = await waitingControl();

    const row = rowOf(await list(), id);

    expect(row.autoRunWaitReason).toMatchObject({ kind: 'awaiting_approval', needsAction: true });
  });

  test('行2: 照合の途中は承認待ちにしない', async () => {
    const control = await waitingControl();
    const task = await makeTask();
    await transition(task.id, 'file_saved:plan');
    await queueItem(task.id, 'running');

    await expectOnlyControlWaits(control, task.id);
  });

  test('行2: 自動承認が有効なら記録なしでは待ちにしない', async () => {
    const control = await waitingControl();
    const task = await makeTask({ autoApprovePlan: true });
    const global = await makeTask();
    const child = await makeTask({ parentId: global.id });
    await db.userSettings.create({
      data: { autoApprovePlan: false, autoApproveSubtaskPlan: true },
    });

    await expectOnlyControlWaits(control, task.id);
    expect(rowOf(await list(), global.id).subtasks[0].id).toBe(child.id);
    expect(rowOf(await list(), global.id).subtasks[0].autoRunWaitReason ?? null).toBeNull();

    await db.userSettings.updateMany({ data: { autoApprovePlan: true } });
    expect(kindOf(await list(), global.id)).toBeNull();
  });

  test('行3: 出し直しの後は返さない', async () => {
    const control = await waitingControl();
    const task = await makeTask({ workflowStatus: 'research_done' });
    await transition(task.id, 'plan_growth_hold');
    await transition(task.id, 'plan_revision_requested', 'research_done');

    await expectOnlyControlWaits(control, task.id);
  });

  test('行3: 承認後は印が残っても返さない', async () => {
    const control = await waitingControl();
    const task = await makeTask({ workflowStatus: 'plan_approved' });
    await transition(task.id, 'plan_growth_hold');
    await transition(task.id, 'manual_plan_approved', 'plan_approved');
    await queueItem(task.id, 'queued', approvalMark());

    await expectOnlyControlWaits(control, task.id);
  });

  test('行4: 既存の承認待ちは変わらない', async () => {
    const task = await makeTask();
    const item = await queueItem(task.id, 'waiting_approval');
    await runningTheme(task.id);
    const control = await waitingControl();

    const first = await list();
    const second = await list();

    expect(rowOf(first, task.id)).toMatchObject({
      autoRunCurrent: true,
      autoRunQueued: false,
      autoRunWaitReason: {
        kind: 'awaiting_approval',
        needsAction: true,
        since: item.updatedAt.toISOString(),
      },
    });
    expect(rowOf(second, task.id)).toEqual(rowOf(first, task.id));
    expect(kindOf(first, control)).toBe('awaiting_approval');
  });
});

describe('1889 の経過', () => {
  test.each(['in-progress', 'todo'])(
    '1889: 枠を返した後も一覧で承認待ちになる (%s)',
    async (status) => {
      const id = await seed1889(status);

      const row = rowOf(await list(), id);

      expect(row).toMatchObject({
        autoRunCurrent: false,
        autoRunQueued: false,
        autoRunWaitingForSlot: false,
        autoRunWaitReason: {
          kind: 'awaiting_approval',
          needsAction: true,
          since: '2026-12-09T10:43:05.889Z',
        },
      });
    },
  );

  test('1889: 差分取得でも承認待ちになる', async () => {
    const since = new Date(Date.now() - 60_000).toISOString();
    const id = await seed1889('in-progress');

    const rows = await list(`?since=${encodeURIComponent(since)}`);

    expect(kindOf(rows, id)).toBe('awaiting_approval');
  });
});

describe('承認待ちの経路', () => {
  test('停止中テーマと手動実行も承認待ちになる', async () => {
    const stopped = await makeTask();
    await db.themeAutoRun.create({ data: { themeId, enabled: false, status: 'idle' } });
    const themeless = await makeTask({ themeId: null, status: 'todo' });

    const rows = await list();

    for (const id of [stopped.id, themeless.id]) {
      expect(rowOf(rows, id)).toMatchObject({
        autoRunQueued: false,
        autoRunWaitReason: { kind: 'awaiting_approval', needsAction: true, since: null },
      });
    }
  });

  test('停止中テーマと手動実行も承認待ちになる (一覧にテーマが1つも無い)', async () => {
    const task = await makeTask({ themeId: null });

    expect(kindOf(await list(), task.id)).toBe('awaiting_approval');
  });

  test.each([
    'plan_forbidden_change_hold',
    'auto_approve_blocked_forbidden_change',
    'manual_plan_rejected',
  ])('人待ちの記録ごとに承認待ちになる: %s', async (cause) => {
    const task = await makeTask({ autoApprovePlan: true });
    await transition(task.id, cause);

    expect(kindOf(await list(), task.id)).toBe('awaiting_approval');
  });

  test('古い保留の記録は現在の待ちにしない', async () => {
    const control = await waitingControl();
    const task = await makeTask();
    await transition(task.id, 'plan_growth_hold');
    await transition(task.id, 'file_saved:plan');
    await queueItem(task.id, 'running');

    await expectOnlyControlWaits(control, task.id);
  });

  test('記録専用の遷移は保留を隠さない', async () => {
    const task = await makeTask({ autoApprovePlan: true });
    await transition(task.id, 'plan_growth_hold');
    await transition(task.id, 'solo_wait_ended');

    expect(kindOf(await list(), task.id)).toBe('awaiting_approval');
  });

  test('実行中は承認待ちにしない', async () => {
    const control = await waitingControl();
    const task = await makeTask();
    await transition(task.id, 'plan_growth_hold');
    await queueItem(task.id, 'waiting_approval');
    await startExecution(task.id);

    await expectOnlyControlWaits(control, task.id);
  });

  test('終了したタスクは返さない', async () => {
    const control = await waitingControl();
    const done = await makeTask({ status: 'done' });
    const cancelled = await makeTask({ status: 'cancelled' });
    await transition(done.id, 'plan_growth_hold');
    await transition(cancelled.id, 'plan_growth_hold');

    await expectOnlyControlWaits(control, done.id);
    await expectOnlyControlWaits(control, cancelled.id);
  });

  test('子タスクにも付く', async () => {
    const parent = await makeTask({ workflowStatus: 'in_progress' });
    const child = await makeTask({ parentId: parent.id });
    await transition(child.id, 'plan_growth_hold');

    const row = rowOf(await list(), parent.id).subtasks[0];

    expect(row.id).toBe(child.id);
    expect(row.autoRunWaitReason?.kind).toBe('awaiting_approval');
  });

  test('読み取り失敗時は主張しない', async () => {
    const task = await waitingControl();
    expect(kindOf(await list(), task)).toBe('awaiting_approval');

    brokenModel = 'agentExecution';

    expect(kindOf(await list(), task)).toBeNull();
  });
});
