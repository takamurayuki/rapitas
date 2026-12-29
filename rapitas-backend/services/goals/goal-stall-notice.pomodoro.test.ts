/**
 * goal-stall-notice.pomodoro.test
 *
 * A completed work pomodoro on a goal's task counts as movement. Runs
 * notifyStalledGoals with its default Prisma store and the real
 * createNotification; the stand-in returns only what is selected and applies the
 * nested where / orderBy / take, so a missing filter changes the outcome.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = Record<string, unknown>;
interface Query {
  select: Record<string, true | Query>;
  where?: Row;
  orderBy?: Record<string, 'asc' | 'desc'>;
  take?: number;
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, wanted]) => {
    if (wanted === null || typeof wanted !== 'object') return row[key] === wanted;
    return row[key] !== (wanted as { not: unknown }).not;
  });
}

function pick(row: Row, select: Query['select']): Row {
  return Object.fromEntries(
    Object.entries(select).map(([key, query]) => {
      if (query === true) return [key, row[key]];
      let children = (row[key] as Row[]).filter((c) => matches(c, query.where ?? {}));
      for (const [field, direction] of Object.entries(query.orderBy ?? {})) {
        const sign = direction === 'asc' ? 1 : -1;
        children = [...children].sort(
          (a, b) => sign * ((a[field] as Date).getTime() - (b[field] as Date).getTime()),
        );
      }
      return [key, children.slice(0, query.take).map((c) => pick(c, query.select))];
    }),
  );
}

const NOW = new Date('2026-12-22T09:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

const session = (days: number, over: Row = {}): Row => ({
  type: 'work',
  status: 'completed',
  completedAt: ago(days),
  ...over,
});

let sessions: Row[] = [];
let notices: { type: string; message: string }[] = [];

const goalRow = (): Row => ({
  id: 7,
  name: '資格試験',
  updatedAt: ago(10),
  tasks: [
    {
      id: 1,
      title: '模擬試験',
      status: 'todo',
      parentId: null,
      milestoneId: null,
      workflowStatus: null,
      createdAt: ago(10),
      updatedAt: ago(10),
      pomodoroSessions: sessions,
    },
  ],
  milestones: [],
  reflections: [],
});

mock.module('../../config/database', () => ({
  prisma: {
    project: {
      findMany: async ({ select }: Query) => [pick(goalRow(), select)],
    },
    notification: {
      findFirst: async () => null,
      create: async ({ data }: { data: { type: string; message: string } }) => {
        notices.push(data);
        return data;
      },
      count: async () => notices.length,
    },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
mock.module('../communication/webhook-notification-service', () => ({
  sendWebhookNotification: async () => undefined,
  invalidateWebhookCache: () => undefined,
}));

const { notifyStalledGoals } = await import('./goal-stall-notice');

async function stalledMessages(rows: Row[]): Promise<string[]> {
  sessions = rows;
  await notifyStalledGoals(NOW);
  return notices.filter((n) => n.type === 'goal_stalled').map((n) => n.message);
}

beforeEach(() => {
  sessions = [];
  notices = [];
});

describe('notifyStalledGoals with pomodoros', () => {
  test('場面8: 直近の学習があれば知らせない', async () => {
    expect(await stalledMessages([session(2)])).toEqual([]);
  });

  test('場面9: 8日前の学習なら8日間の停滞として1件知らせる', async () => {
    const messages = await stalledMessages([session(8)]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('8日間');
  });

  test.each(['cancelled', 'active', 'paused'])(
    '場面10: 中止したポモドーロは動きに数えない (%s)',
    async (status) => {
      const messages = await stalledMessages([session(2, { status })]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain('10日間');
    },
  );

  test('休憩と completedAt の無いものは動きに数えない', async () => {
    const messages = await stalledMessages([
      session(2, { type: 'break' }),
      session(2, { completedAt: null }),
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('10日間');
  });

  test('同じタスクでは新しい完了を使う', async () => {
    expect(await stalledMessages([session(9), session(2)])).toEqual([]);
  });
});
