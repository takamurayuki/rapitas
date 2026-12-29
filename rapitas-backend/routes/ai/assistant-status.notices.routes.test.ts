/**
 * assistant-status.notices.routes tests (task 2312)
 *
 * "いま何が動いている？" through POST /assistant/status with the production
 * notification reads. Only the table is a stand-in (this job has no SQLite
 * client); it applies the `where` and `orderBy` it is given and throws on any
 * condition it does not know, so a widened or dropped condition shows.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface Row {
  id: number;
  type: string;
  title: string;
  message: string;
  isRead: boolean;
  createdAt: Date;
}

let rows: Row[] = [];
let failCount = false;
let failReport = false;

type Where = Record<string, unknown>;

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'isRead') return row.isRead === cond;
    if (key === 'type') {
      if (typeof cond === 'string') return row.type === cond;
      const c = cond as { not?: string };
      if (Object.keys(c).join() === 'not') return row.type !== c.not;
    }
    if (key === 'createdAt') {
      const { gte, lt, ...rest } = cond as { gte: Date; lt: Date };
      if (Object.keys(rest).length === 0) return row.createdAt >= gte && row.createdAt < lt;
    }
    throw new Error(`unknown condition: ${key}`);
  });
}

function select(args: { where: Where; orderBy?: Array<Record<string, string>>; take?: number }) {
  const found = rows.filter((r) => matches(r, args.where));
  for (const order of [...(args.orderBy ?? [])].reverse()) {
    const [[key, dir]] = Object.entries(order);
    if ((key !== 'createdAt' && key !== 'id') || dir !== 'desc') throw new Error('unknown order');
    found.sort((a, b) => Number(b[key]) - Number(a[key]));
  }
  return found.slice(0, args.take);
}

mock.module('../../config/database', () => ({
  prisma: {
    notification: {
      count: async (args: { where: Where }) => {
        if (failCount) throw new Error('db down');
        return select(args).length;
      },
      findMany: async (args: Parameters<typeof select>[0]) => select(args),
      findFirst: async (args: Parameters<typeof select>[0]) => {
        if (failReport) throw new Error('db down');
        return select(args)[0] ?? null;
      },
    },
  },
  ensureDatabaseConnection: async () => {},
}));

const { createAssistantStatusRoutes } = await import('./assistant-status.routes');
const { createPrismaStatusSource } =
  await import('../../services/assistant/status/status-prisma-source');
const { NOW, ago, source } = await import('../../services/assistant/status/status-source.fixture');

const real = createPrismaStatusSource();
const app = createAssistantStatusRoutes({
  source: () => ({
    ...source(),
    now: () => NOW,
    readUnreadNotices: real.readUnreadNotices,
    readDailyReport: real.readDailyReport,
  }),
  record: async () => 1,
});

interface Section {
  key: string;
  lines: string[];
  notes?: string[];
  failed?: boolean;
}

async function ask() {
  const res = await app.handle(
    new Request('http://localhost/assistant/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'いま何が動いている？' }),
    }),
  );
  const { sections } = (await res.json()) as { sections: Section[] };
  return {
    keys: sections.map((s) => s.key),
    unread: sections.find((s) => s.key === 'unreadNotices'),
    report: sections.find((s) => s.key === 'dailyReport'),
  };
}

let nextId = 1;
function add(patch: Partial<Row>): void {
  const id = patch.id ?? nextId++;
  rows.push({
    id,
    type: 'task_completed',
    title: `知らせ${id}`,
    message: `本文${id}`,
    isRead: false,
    createdAt: ago(60),
    ...patch,
  });
}
/** `n` unread notices, 知らせ1 the oldest. */
const unreadRows = (n: number) => {
  for (let i = 1; i <= n; i++) add({ createdAt: ago(100 - i) });
};
/** A daily report at a UTC instant; NOW is 12:00 JST on 11-29. */
const report = (at: string, message: string, isRead = false) =>
  add({ type: 'daily_report', message, isRead, createdAt: new Date(at) });

const NO_UNREAD = ['未読の知らせはありません'];
const NO_REPORT = ['今日の日報はまだありません'];

beforeEach(() => {
  rows = [];
  nextId = 1;
  failCount = false;
  failReport = false;
});

describe('POST /assistant/status: 未読の知らせと今日の日報', () => {
  test('場面1: 未読3件', async () => {
    unreadRows(3);
    add({ isRead: true, createdAt: ago(1) });
    const { keys, unread } = await ask();
    expect(keys).toEqual([
      'slots',
      'awaitingCi',
      'awaitingApproval',
      'unreadNotices',
      'dailyReport',
    ]);
    expect(unread?.lines).toEqual(['未読の知らせ 3件', '知らせ3', '知らせ2', '知らせ1']);
    expect(unread?.notes).toBeUndefined();
  });

  test('場面2: 未読7件', async () => {
    unreadRows(7);
    const { unread } = await ask();
    expect(unread?.lines).toEqual([
      '未読の知らせ 7件',
      '知らせ7',
      '知らせ6',
      '知らせ5',
      '知らせ4',
      '知らせ3',
    ]);
    expect(unread?.notes).toEqual(['ほか2件']);
  });

  test('未読が5件ちょうどなら「ほか」を出さない', async () => {
    unreadRows(5);
    const { unread } = await ask();
    expect(unread?.lines).toHaveLength(6);
    expect(unread?.notes).toBeUndefined();
  });

  test('場面3: 未読0件', async () => {
    add({ isRead: true });
    const { unread } = await ask();
    expect(unread?.lines).toEqual(NO_UNREAD);
  });

  test('場面4: 知らせの読み取りが失敗', async () => {
    unreadRows(1);
    failCount = true;
    const { keys, unread, report: daily } = await ask();
    expect(unread).toMatchObject({
      lines: ['未読の知らせ: 取得に失敗しました'],
      failed: true,
    });
    expect(keys.slice(0, 3)).toEqual(['slots', 'awaitingCi', 'awaitingApproval']);
    expect(daily?.lines).toEqual(NO_REPORT);
  });

  test('日報の読み取りが失敗しても未読は残る', async () => {
    unreadRows(1);
    failReport = true;
    const { unread, report: daily } = await ask();
    expect(daily).toMatchObject({ lines: ['今日の日報: 取得に失敗しました'], failed: true });
    expect(unread?.lines).toEqual(['未読の知らせ 1件', '知らせ1']);
  });

  test('場面5: 今日の日報が2件', async () => {
    report('2026-11-29T03:00:00Z', '12時の日報');
    report('2026-11-29T00:00:00Z', '9時の日報');
    const { report: daily } = await ask();
    expect(daily?.lines).toEqual(['12時の日報']);
  });

  test('場面6: 昨日の日報だけ', async () => {
    report('2026-11-28T03:00:00Z', '昨日の日報');
    const { report: daily } = await ask();
    expect(daily?.lines).toEqual(NO_REPORT);
  });

  test('日本時間0時ちょうどは今日、直前は昨日', async () => {
    report('2026-11-28T14:59:59.999Z', '昨日の日報');
    expect((await ask()).report?.lines).toEqual(NO_REPORT);
    report('2026-11-28T15:00:00Z', '0時の日報');
    expect((await ask()).report?.lines).toEqual(['0時の日報']);
  });

  test('同じ時刻の知らせは id の降順', async () => {
    add({ id: 1 });
    add({ id: 3 });
    add({ id: 2 });
    const { unread } = await ask();
    expect(unread?.lines.slice(1)).toEqual(['知らせ3', '知らせ2', '知らせ1']);
  });

  test('場面7: 未読の日報が1件だけ', async () => {
    report('2026-11-29T00:00:00Z', '日報の要約');
    const { unread, report: daily } = await ask();
    expect(unread?.lines).toEqual(NO_UNREAD);
    expect(daily?.lines).toEqual(['日報の要約']);
  });

  test('既読の日報も今日の日報に出す', async () => {
    report('2026-11-29T00:00:00Z', '既読の日報', true);
    expect((await ask()).report?.lines).toEqual(['既読の日報']);
  });

  test('場面8: 答えたあとも isRead は変わらない', async () => {
    unreadRows(2);
    report('2026-11-29T00:00:00Z', '日報');
    const { unread } = await ask();
    expect(unread?.lines[0]).toBe('未読の知らせ 2件');
    expect(rows.map((r) => r.isRead)).toEqual([false, false, false]);
  });
});
