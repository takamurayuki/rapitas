/**
 * awaiting-approval-lookup.test
 *
 * Task 1738: which `plan_created` tasks are listed as waiting for a human, and why, read from a
 * REAL SQLite database; plus the wiring of ラピ's real status source to this lookup.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-awaiting-approval-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

let broken = false;
const client = new Proxy(db, {
  get(target, key) {
    if (broken && key === 'task') throw new Error('db down');
    return Reflect.get(target, key);
  },
});
const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../config/database', () => ({ prisma: client }));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
mock.module('../../config', () => ({ prisma: client, createLogger: () => logger }));

const lookup = await import('./awaiting-approval-lookup');
const { readAwaitingApproval, listAwaitingApproval } = lookup;
const { PLAN_GROWTH_HOLD_CAUSE } = await import('./plan-growth/plan-growth-gate');
const { PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE } = await import('./forbidden-change-plan-hold');
const { createPrismaStatusSource } = await import('../assistant/status/status-prisma-source');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let themeId = 0;

beforeEach(async () => {
  broken = false;
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  themeId = (await db.theme.create({ data: { name: 't' } })).id;
});

const at = (min: number) => new Date(Date.UTC(2026, 11, 3, 0, min));

async function task(title: string, patch: Record<string, unknown> = {}): Promise<number> {
  const row = await db.task.create({
    data: { title, themeId, status: 'in-progress', workflowStatus: 'plan_created', ...patch },
  });
  return row.id;
}

const mark = (kind: string, since: Date) =>
  JSON.stringify({ parked: { kind, since: since.toISOString() } });

const item = (taskId: number, status: string, extra: Record<string, unknown> = {}) =>
  db.workflowQueueItem.create({ data: { taskId, status, currentPhase: 'plan', ...extra } });

const parked = (taskId: number, min = 0) =>
  item(taskId, 'queued', { result: mark('approval', at(min)) });

const move = (
  taskId: number,
  cause: string,
  from = 'plan_created',
  to = 'plan_created',
  metadata: Record<string, unknown> = {},
) =>
  db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: from,
      toStatus: to,
      actor: 'system',
      cause,
      metadata: JSON.stringify(metadata),
    },
  });

const ids = async () => (await readAwaitingApproval(themeId)).map((e) => e.taskId);

describe('掲載の判定', () => {
  test('waiting_approval の項目は載り、since は項目の updatedAt', async () => {
    const a = await task('A');
    const row = await item(a, 'waiting_approval');
    expect(await readAwaitingApproval(themeId)).toEqual([
      {
        taskId: a,
        title: 'A',
        cause: 'manual_approval',
        detail: null,
        since: row.updatedAt.toISOString(),
      },
    ]);
  });

  test('approval の待機印は載り、since は印の since', async () => {
    const a = await task('A');
    await parked(a, 7);
    expect((await readAwaitingApproval(themeId))[0]?.since).toBe(at(7).toISOString());
  });

  test.each([
    ['queued で印なし', 'queued', null],
    ['queued で別の kind', 'queued', mark('overlap', at(0))],
    ['running', 'running', null],
    ['completed だけ', 'completed', null],
  ])('%s は載せない', async (_name, status, result) => {
    await item(await task('A'), status, { result });
    expect(await ids()).toEqual([]);
  });

  test('項目なしは載せない', async () => {
    await task('A');
    expect(await ids()).toEqual([]);
  });

  test('開いている項目のうち id が最大の1件で決める', async () => {
    const a = await task('A');
    await item(a, 'waiting_approval');
    await item(a, 'running');
    expect(await ids()).toEqual([]);
  });

  test('新しい項目が終了済みなら、残っている開いた項目で決める', async () => {
    const a = await task('A');
    await item(a, 'waiting_approval');
    await item(a, 'cancelled');
    expect(await ids()).toEqual([a]);
  });

  test.each([
    [{ status: 'done' }],
    [{ status: 'cancelled' }],
    [{ workflowStatus: 'plan_approved' }],
  ])('%p は載せない', async (patch) => {
    await item(await task('A', patch), 'waiting_approval');
    expect(await ids()).toEqual([]);
  });

  test('テーマで絞り、引数なしは全テーマ（テーマなしも含む）、古い順', async () => {
    const other = (await db.theme.create({ data: { name: 'o' } })).id;
    const late = await task('late');
    const early = await task('early');
    const elsewhere = await task('elsewhere', { themeId: other });
    const loose = await task('loose', { themeId: null });
    await parked(late, 30);
    await parked(early, 10);
    await parked(elsewhere, 20);
    await parked(loose, 40);
    expect(await ids()).toEqual([early, late]);
    expect((await readAwaitingApproval()).map((e) => e.taskId)).toEqual([
      early,
      elsewhere,
      late,
      loose,
    ]);
  });

  test('since が同じなら taskId の順', async () => {
    const a = await task('A');
    const b = await task('B');
    await parked(b, 1);
    await parked(a, 1);
    expect(await ids()).toEqual([a, b]);
  });

  test('対象が0件なら空', async () => {
    expect(await readAwaitingApproval()).toEqual([]);
  });
});

describe('待ちの理由', () => {
  const reasonOf = async () => {
    const [entry] = await readAwaitingApproval(themeId);
    return { cause: entry?.cause, detail: entry?.detail };
  };
  const waiting = async () => {
    const a = await task('A');
    await parked(a);
    await move(a, 'file_saved:plan', 'research_done', 'plan_created');
    return a;
  };

  test('定数は記録側と一致する', () => {
    expect(lookup.GROWTH_HOLD_CAUSE).toBe(PLAN_GROWTH_HOLD_CAUSE);
    expect(lookup.FORBIDDEN_CHANGE_HOLD_CAUSE).toBe(PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE);
  });

  test.each([PLAN_GROWTH_HOLD_CAUSE, PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE])(
    '%s は後続の解放の記録があっても残る',
    async (cause) => {
      const a = await waiting();
      await move(a, cause);
      await move(a, 'approval_pause_released');
      expect(await reasonOf()).toEqual({ cause, detail: null });
    },
  );

  test('却下は理由の文を持つ', async () => {
    const a = await waiting();
    await move(a, 'manual_plan_rejected', 'plan_created', 'plan_created', { reason: '広すぎる' });
    expect(await reasonOf()).toEqual({ cause: 'manual_plan_rejected', detail: '広すぎる' });
  });

  test.each([[{ reason: null }], [{ reason: 3 }]])('却下の理由 %p は detail null', async (meta) => {
    const a = await waiting();
    await move(a, 'manual_plan_rejected', 'plan_created', 'plan_created', meta);
    expect(await reasonOf()).toEqual({ cause: 'manual_plan_rejected', detail: null });
  });

  test('記録がなければ manual_approval', async () => {
    await waiting();
    expect(await reasonOf()).toEqual({ cause: 'manual_approval', detail: null });
  });

  test('区間より古い保留の理由は使わない', async () => {
    const a = await waiting();
    await move(a, PLAN_GROWTH_HOLD_CAUSE);
    await move(a, 'revision', 'plan_created', 'research_done');
    await move(a, 'file_saved:plan', 'research_done', 'plan_created');
    expect((await reasonOf()).cause).toBe('manual_approval');
  });

  test('却下は区間をまたいで有効', async () => {
    const a = await waiting();
    await move(a, 'manual_plan_rejected');
    await move(a, 'revision', 'plan_created', 'research_done');
    await move(a, 'file_saved:plan', 'research_done', 'plan_created');
    expect((await reasonOf()).cause).toBe('manual_plan_rejected');
  });

  test('後の手動承認より前の却下は使わない', async () => {
    const a = await waiting();
    await move(a, 'manual_plan_rejected');
    await move(a, 'manual_plan_approved', 'plan_created', 'plan_approved');
    await move(a, 'file_saved:plan', 'research_done', 'plan_created');
    expect((await reasonOf()).cause).toBe('manual_approval');
  });
});

describe('読み取り失敗と配線', () => {
  test('read は例外を投げ、list は空を返す', async () => {
    broken = true;
    await expect(readAwaitingApproval(themeId)).rejects.toThrow('db down');
    expect(await listAwaitingApproval(themeId)).toEqual([]);
  });

  test('実データ源は停止中テーマの待ちも返し、失敗は例外にする', async () => {
    const a = await task('A');
    await parked(a);
    await db.themeAutoRun.create({ data: { themeId, status: 'idle' } });
    const source = createPrismaStatusSource();
    expect((await source.listAwaitingApproval()).map((e) => e.taskId)).toEqual([a]);
    broken = true;
    await expect(source.listAwaitingApproval()).rejects.toThrow('db down');
  });
});
