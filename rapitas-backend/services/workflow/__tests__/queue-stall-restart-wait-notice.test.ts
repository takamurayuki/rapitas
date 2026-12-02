/**
 * queue-stall-restart-wait-notice.test
 *
 * The user-facing notice of a stall: a restart wait names its reason and age
 * and is not swallowed by an unread notice of another stall (task 1662).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

interface Row {
  type: string;
  title: string;
  message: string;
  metadata: string;
}
const rows: Row[] = [];
let readFails = false;

// Real dedup helper over an in-memory table: every row is unread.
const prisma = {
  notification: {
    findFirst: async (args: { where: { type: string; metadata: { contains: string } } }) => {
      if (readFails) throw new Error('db down');
      const { type, metadata } = args.where;
      return rows.find((r) => r.type === type && r.metadata.includes(metadata.contains)) ?? null;
    },
    create: async (args: { data: Row }) => {
      rows.push(args.data);
    },
  },
};
mock.module('../../../config', () => ({ prisma }));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { notifyQueueStalledRunnerAlive } = await import('../auto-run/auto-run-notifications-hold');

const RESTART_WAIT = { waitReason: 'auto-merge-in-progress', restartWaitMinutes: 12 };
const i18nOf = (row: Row): { key: string; params: Record<string, unknown> } =>
  JSON.parse(row.metadata).i18n;

beforeEach(() => {
  rows.length = 0;
  readFails = false;
});

describe('notifyQueueStalledRunnerAlive', () => {
  test('names the restart wait, its reason and its age', async () => {
    await notifyQueueStalledRunnerAlive(1577, 4, RESTART_WAIT);
    expect(rows[0].type).toBe('auto_run_queue_stalled');
    expect(rows[0].message).toContain('再起動の待ち');
    expect(rows[0].message).toContain('auto-merge-in-progress');
    expect(rows[0].message).toContain('12 分');
    expect(i18nOf(rows[0]).key).toBe(
      'notification.types.auto_run_queue_stalled_restart_wait.title',
    );
    expect(i18nOf(rows[0]).params).toMatchObject(RESTART_WAIT);
  });

  test('an unread notice of another stall does not swallow the restart-wait one', async () => {
    await notifyQueueStalledRunnerAlive(1577, 4);
    await notifyQueueStalledRunnerAlive(1577, 4, RESTART_WAIT);
    expect(rows.map((r) => r.title)).toEqual([
      '自動実行: キューが消費されていません（要調査）',
      '自動実行: 再起動の待ちでキューが止まっています',
    ]);
  });

  test('each kind is still created once while unread', async () => {
    await notifyQueueStalledRunnerAlive(1577, 4, RESTART_WAIT);
    await notifyQueueStalledRunnerAlive(1577, 9, RESTART_WAIT);
    await notifyQueueStalledRunnerAlive(1577, 4);
    await notifyQueueStalledRunnerAlive(1577, 9);
    expect(rows).toHaveLength(2);
  });

  test('keeps the previous wording without a restart wait, even with no task', async () => {
    await notifyQueueStalledRunnerAlive(null, 4);
    expect(rows[0].message).toContain('overlap-guard');
    expect(i18nOf(rows[0]).key).toBe('notification.types.auto_run_queue_stalled.title');
  });

  test('a failed read neither throws nor creates a notice', async () => {
    readFails = true;
    await notifyQueueStalledRunnerAlive(1577, 4, RESTART_WAIT);
    expect(rows).toHaveLength(0);
  });
});
