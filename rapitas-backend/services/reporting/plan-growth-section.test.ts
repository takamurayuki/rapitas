/**
 * plan-growth-section — the daily report shows carved-out tasks, plan revisions
 * and the file growth over the baseline, from the plan-growth records
 * (task 1623).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

process.env.RAPITAS_DATA_DIR = mkdtempSync(join(tmpdir(), 'rapitas-plan-growth-report-'));

type Filter = string | { in: string[] };
interface Row {
  id: number;
  eventType: string;
  correlationId: string;
  payload: string;
  createdAt: Date;
}
interface Args {
  where: { eventType?: Filter; correlationId?: Filter; createdAt?: { gte?: Date; lte?: Date } };
  orderBy?: unknown;
}

let rows: Row[] = [];
let failReadAt = 0;
let reads = 0;
let decisions: unknown[] = [];
let aiMode: 'cli' | 'off' = 'off';

const matches = (value: string, f?: Filter) =>
  f === undefined || (typeof f === 'string' ? value === f : f.in.includes(value));
const select = ({ where }: Args) =>
  rows.filter(
    (r) =>
      matches(r.eventType, where.eventType) &&
      matches(r.correlationId, where.correlationId) &&
      (!where.createdAt?.gte || r.createdAt >= where.createdAt.gte) &&
      (!where.createdAt?.lte || r.createdAt <= where.createdAt.lte),
  );
const none = { findMany: async () => [] as unknown[] };

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    timelineEvent: {
      findMany: async (args: Args) => {
        if (++reads === failReadAt || failReadAt === -1) throw new Error('db down');
        return select(args);
      },
      findFirst: async (args: Args) => {
        const found = select(args);
        return (JSON.stringify(args.orderBy)?.includes('desc') ? found.pop() : found[0]) ?? null;
      },
      create: async ({ data }: { data: Omit<Row, 'id' | 'createdAt'> }) => {
        rows.push({ ...data, id: rows.length + 1, createdAt: new Date() });
      },
      count: async () => 0,
    },
    task: { ...none, findUnique: async () => ({ workflowStatus: 'plan_created' }) },
    notification: { findFirst: async () => null, count: async () => 0 },
    gitHubPullRequest: none,
    knowledgeEntry: none,
    decisionLog: { findMany: async () => decisions },
    themeAutoRun: none,
    workflowTransition: none,
  },
}));
const createNotificationMock = mock(async (p: Record<string, unknown>) => ({ id: 1, ...p }));
mock.module('../communication/notification-service', () => ({
  createNotification: createNotificationMock,
}));
mock.module('../../utils/ai-client', () => ({
  getAuxAiMode: () => aiMode,
  callClaudeCli: async () => ({ content: 'AI整形済みレポート' }),
  getApiKeyForProvider: async () => null,
}));
mock.module('./briefing/briefing-hook', () => ({ runBriefingHook: async () => {} }));

const { formatPlanGrowthSection } = await import('./plan-growth-section');
const { collectPlanGrowth, PLAN_GROWTH_REPORT_EVENTS: EVENTS } =
  await import('./daily-report-collect');
const { runDailyReport } = await import('./daily-report-service');
const { PLAN_VERSION_EVENT, recordPlanVersion } =
  await import('../workflow/plan-growth/plan-version-record');
const { PLAN_GROWTH_EVENTS, recordPlanBaseline } =
  await import('../workflow/plan-growth/plan-baseline');

const NOW = new Date(2026, 10, 30, 7, 0, 0);
const SINCE = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
const INSIDE = new Date(NOW.getTime() - 60_000);
const BEFORE = new Date(SINCE.getTime() - 60_000);

function add(taskId: number, eventType: string, payload: unknown, createdAt = INSIDE): void {
  rows.push({
    id: rows.length + 1,
    eventType,
    correlationId: `task_${taskId}`,
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    createdAt,
  });
}
const version = (taskId: number, sha256: string, declaredFileCount: unknown, at?: Date) =>
  add(taskId, EVENTS.version, { sha256, declaredFileCount }, at);
const baseline = (taskId: number, sha256: string, declaredFileCount: number, at?: Date) =>
  add(taskId, EVENTS.baseline, { sha256, declaredFileCount }, at);
const settled = (taskId: number, followUpTaskIds: number[], at?: Date) =>
  add(taskId, EVENTS.settled, { seq: 1, followUpTaskIds }, at);

/** 2 follow-ups (cumulative rows), 3 revisions, 5 files over the baseline. */
function fixture(at: Date): void {
  baseline(7, 'base', 4, at);
  version(7, 'r1', 6, at);
  version(7, 'r2', 9, at);
  version(7, 'r3', 4, at);
  settled(7, [101], at);
  settled(7, [101, 102], at);
}

const collect = () => collectPlanGrowth(SINCE, NOW);

beforeEach(() => {
  rows = [];
  reads = 0;
  failReadAt = 0;
  decisions = [];
  aiMode = 'off';
  createNotificationMock.mockClear();
});

describe('formatPlanGrowthSection', () => {
  const summary = {
    carvedTaskCount: 2,
    followUpTaskIds: [101, 102],
    revisionCount: 3,
    addedFileCount: 5,
    activeTaskCount: 1,
    noBaselineTaskCount: 0,
  };

  test('shows the three items and notes missing baselines only when there are some', () => {
    const md = formatPlanGrowthSection(summary);
    expect(md).toContain('## 計画の広がり');
    expect(md).toContain('基準以降の累積');
    expect(md).toContain('| 切り出し件数 | 2件 |');
    expect(md).toContain('| 作り直し回数 | 3回 |');
    expect(md).toContain('| 基準からの増加 | 5件 |');
    expect(md).not.toContain('記録がないタスク');
    expect(formatPlanGrowthSection({ ...summary, noBaselineTaskCount: 1 })).toContain(
      '記録がないタスク 1件',
    );
  });

  test('says the lookup failed instead of showing zeros', () => {
    const md = formatPlanGrowthSection(null);
    expect(md).toContain('計画の広がりの記録を取得できませんでした。');
    expect(md).not.toContain('| 切り出し件数 |');
  });
});

describe('collectPlanGrowth', () => {
  test('returns all zeros when nothing was recorded', async () => {
    expect(await collect()).toEqual({
      carvedTaskCount: 0,
      followUpTaskIds: [],
      revisionCount: 0,
      addedFileCount: 0,
      activeTaskCount: 0,
      noBaselineTaskCount: 0,
    });
  });

  test('unions cumulative follow-ups and keeps the largest version after the baseline', async () => {
    fixture(INSIDE);
    settled(7, [101, 102]); // the same carve-out recorded twice
    expect(await collect()).toMatchObject({
      carvedTaskCount: 2,
      followUpTaskIds: [101, 102],
      revisionCount: 3,
      addedFileCount: 5,
      activeTaskCount: 1,
    });
  });

  test('ignores pre-baseline versions, the baseline content and repeated content', async () => {
    version(1, 'draft', 30);
    baseline(1, 'base', 4);
    version(1, 'base', 4);
    version(1, 'a', 2);
    version(1, 'a', 2);
    expect(await collect()).toMatchObject({ revisionCount: 1, addedFileCount: 0 });
  });

  test('sums over tasks, uses the oldest baseline and survives broken payloads', async () => {
    fixture(INSIDE);
    baseline(8, 'base', 2);
    baseline(8, 'later', 100);
    version(8, 'x', 'many');
    version(8, 'y', 3);
    add(9, EVENTS.baseline, '{broken');
    version(9, 'z', 50);
    version(10, 'z', 50);
    expect(await collect()).toMatchObject({
      revisionCount: 5,
      addedFileCount: 6,
      activeTaskCount: 4,
      noBaselineTaskCount: 2,
    });
  });

  test('counts cumulatively for active tasks only, window edges included', async () => {
    baseline(1, 'base', 1, BEFORE);
    version(1, 'a', 3, BEFORE);
    version(1, 'b', 2, SINCE);
    fixture(BEFORE); // task 7 has no record inside the window
    settled(2, [200], NOW);
    settled(3, [300], new Date(NOW.getTime() + 1));
    expect(await collect()).toMatchObject({
      carvedTaskCount: 1,
      followUpTaskIds: [200],
      revisionCount: 2,
      addedFileCount: 2,
      activeTaskCount: 2,
    });
  });

  test('returns null when either read fails', async () => {
    fixture(INSIDE);
    failReadAt = 1;
    expect(await collect()).toBeNull();
    reads = 0;
    failReadAt = 2;
    expect(await collect()).toBeNull();
  });
});

describe('agreement with the writers', () => {
  test('event names match, and records written by the real writers are counted', async () => {
    expect(EVENTS).toEqual({
      version: PLAN_VERSION_EVENT,
      baseline: PLAN_GROWTH_EVENTS.baseline,
      settled: PLAN_GROWTH_EVENTS.settled,
    });
    const plan = (files: string[]) =>
      `# plan\n\n## 変更予定ファイル\n\n${files.map((f) => `- \`${f}\``).join('\n')}\n`;
    const save = (text: string) =>
      recordPlanVersion(5, text, createHash('sha256').update(text).digest('hex'), text.length);
    const first = plan(['a/one.ts']);
    await save(first);
    await recordPlanBaseline(5, first, 'auto');
    await save(plan(['a/one.ts', 'a/two.ts', 'a/three.ts']));
    expect(await collectPlanGrowth(SINCE, new Date())).toMatchObject({
      revisionCount: 1,
      addedFileCount: 2,
      noBaselineTaskCount: 0,
    });
  });
});

describe('runDailyReport plan growth section', () => {
  const sent = () =>
    createNotificationMock.mock.calls[0]![0] as unknown as {
      metadata: { reportMarkdown: string; sections: { planGrowth: unknown } };
    };
  const expectCounts = (md: string) => {
    expect(md).toContain('| 切り出し件数 | 2件 |');
    expect(md).toContain('| 作り直し回数 | 3回 |');
    expect(md).toContain('| 基準からの増加 | 5件 |');
  };

  test('the body and the metadata carry the three values', async () => {
    fixture(new Date(Date.now() - 60_000));
    expect(await runDailyReport()).toBe(1);
    expectCounts(sent().metadata.reportMarkdown);
    expect(sent().metadata.sections.planGrowth).toMatchObject({
      carvedTaskCount: 2,
      revisionCount: 3,
      addedFileCount: 5,
    });
  });

  test('the section stays after the AI-formatted body', async () => {
    aiMode = 'cli';
    fixture(new Date(Date.now() - 60_000));
    decisions = [{ id: 1, decision: 'd', rationale: 'r', confidence: 1 }]; // non-empty day
    expect(await runDailyReport()).toBe(1);
    const md = sent().metadata.reportMarkdown;
    expect(md.startsWith('AI整形済みレポート')).toBe(true);
    expectCounts(md);
  });

  test('a failed lookup still ships the report with a note', async () => {
    failReadAt = -1; // every timeline read fails
    expect(await runDailyReport()).toBe(1);
    expect(sent().metadata.reportMarkdown).toContain('計画の広がりの記録を取得できませんでした。');
    expect(sent().metadata.sections.planGrowth).toBeNull();
  });
});
