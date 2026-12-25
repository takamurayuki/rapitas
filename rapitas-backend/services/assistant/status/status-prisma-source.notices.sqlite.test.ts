/**
 * status-prisma-source.notices.sqlite.test (task 2312)
 *
 * The two notification reads on a real SQLite database built from the
 * production init SQL: which rows count as unread, the order, and where the
 * JST day begins and ends.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { installSqliteJuryHarness } from '../../workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const { createPrismaStatusSource } = await import('./status-prisma-source');
const source = createPrismaStatusSource();

/** 2026-11-29 00:00 JST. */
const DAY_START = new Date('2026-11-28T15:00:00Z');

function add(type: string, title: string, at: string, isRead = false) {
  return db.notification.create({
    data: { type, title, message: `${title}の本文`, isRead, createdAt: new Date(at) },
  });
}

beforeEach(async () => {
  await db.notification.deleteMany();
});
afterAll(async () => {
  await dispose();
});

describe('readUnreadNotices', () => {
  test('未読7件は新しい順の5件と7を返し、日報と既読は数えない', async () => {
    for (const n of [4, 1, 7, 2, 6, 3, 5]) {
      await add('task_completed', `知らせ${n}`, `2026-11-29T00:0${n}:00Z`);
    }
    await add('daily_report', '日報', '2026-11-29T00:30:00Z');
    await add('task_completed', '既読', '2026-11-29T00:40:00Z', true);

    expect(await source.readUnreadNotices(5)).toEqual({
      total: 7,
      titles: ['知らせ7', '知らせ6', '知らせ5', '知らせ4', '知らせ3'],
    });
    expect(await db.notification.count({ where: { isRead: false } })).toBe(8);
  });

  test('0件', async () => {
    expect(await source.readUnreadNotices(5)).toEqual({ total: 0, titles: [] });
  });

  test('同じ時刻の知らせは id の降順', async () => {
    await add('task_completed', '先', '2026-11-29T00:00:00Z');
    await add('task_completed', '後', '2026-11-29T00:00:00Z');
    expect((await source.readUnreadNotices(5)).titles).toEqual(['後', '先']);
  });
});

describe('readDailyReport', () => {
  test('今日の 9:00 と 12:00 からは 12:00 の message を返す', async () => {
    await add('daily_report', '12時', '2026-11-29T03:00:00Z', true);
    await add('daily_report', '9時', '2026-11-29T00:00:00Z');
    await add('daily_report', '昨日', '2026-11-28T03:00:00Z');
    expect(await source.readDailyReport(DAY_START)).toBe('12時の本文');
  });

  test('昨日だけなら null', async () => {
    await add('daily_report', '昨日', '2026-11-28T03:00:00Z');
    expect(await source.readDailyReport(DAY_START)).toBeNull();
  });

  test('日本時間0時ちょうどは今日、直前は昨日', async () => {
    await add('daily_report', '直前', '2026-11-28T14:59:59.999Z');
    expect(await source.readDailyReport(DAY_START)).toBeNull();
    await add('daily_report', '0時', '2026-11-28T15:00:00Z');
    expect(await source.readDailyReport(DAY_START)).toBe('0時の本文');
    await add('daily_report', '翌日', '2026-11-29T15:00:00Z');
    expect(await source.readDailyReport(DAY_START)).toBe('0時の本文');
  });
});
