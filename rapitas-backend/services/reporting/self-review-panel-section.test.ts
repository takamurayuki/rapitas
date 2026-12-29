/**
 * self-review-panel-section.test (task 1634)
 *
 * How the panel's effect is counted. Fixtures use the writers' own event names
 * and correlation ids, so a drift between writer and report turns these red.
 * Storage is an in-memory stand-in for TimelineEvent / WorkflowTransition.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

type Row = {
  id: number;
  eventType: string;
  correlationId: string;
  payload: string;
  createdAt: Date;
};
type Where = {
  eventType?: string;
  cause?: string;
  correlationId?: { in: string[] };
  createdAt?: { gte?: Date; lte?: Date };
};

const SINCE = new Date('2026-11-29T00:00:00Z');
const UNTIL = new Date('2026-11-30T00:00:00Z');
const BEFORE = new Date('2026-11-28T12:00:00Z');
const INSIDE = new Date('2026-11-29T12:00:00Z');
const AFTER = new Date('2026-11-30T12:00:00Z');

let events: Row[] = [];
let transitions: Array<{ taskId: number; cause: string; createdAt: Date }> = [];
let broken = false;
let clock = INSIDE;

const matches = (row: { createdAt: Date }, w: Where) => {
  const r = row as Partial<Row> & { cause?: string; createdAt: Date };
  return (
    (!w.eventType || r.eventType === w.eventType) &&
    (!w.cause || r.cause === w.cause) &&
    (!w.correlationId || w.correlationId.in.includes(r.correlationId!)) &&
    (!w.createdAt?.gte || r.createdAt >= w.createdAt.gte) &&
    (!w.createdAt?.lte || r.createdAt <= w.createdAt.lte)
  );
};
const query =
  <T extends { createdAt: Date }>(rows: () => T[]) =>
  async ({ where }: { where: Where }) => {
    if (broken) throw new Error('db down');
    return rows().filter((r) => matches(r, where));
  };

mock.module('../../config/database', () => ({
  prisma: {
    timelineEvent: { findMany: query(() => events) },
    workflowTransition: { findMany: query(() => transitions) },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

function push(eventType: string, correlationId: string, payload: unknown, createdAt = clock) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  events.push({ id: events.length + 1, eventType, correlationId, payload: raw, createdAt });
}
mock.module('../memory/timeline', () => ({
  appendEvent: async (e: { eventType: string; correlationId: string; payload: unknown }) =>
    push(e.eventType, e.correlationId, e.payload),
}));

const { loadSelfReviewPanelSummary, formatSelfReviewPanelSection, appendSelfReviewPanelSection } =
  await import('./self-review-panel-section');
const { PANEL_EVENTS, panelCorrelationId, runSelfReviewForJob } =
  await import('../workflow/self-check/self-review-once');
const { selfCheckCorrelationId, saveSelfCheckRecord } =
  await import('../workflow/self-check/self-check-record');
const { getAggregatorModel } = await import('../workflow/self-check/self-review-panel');

const finished = (status: string, stats: unknown, at = INSIDE, taskId = 1) =>
  push(PANEL_EVENTS.finished, panelCorrelationId(taskId), { taskId, status, stats }, at);
const resolution = (resolvedKeys: string[], at: Date, taskId = 1) =>
  push(PANEL_EVENTS.resolution, panelCorrelationId(taskId), { taskId, resolvedKeys }, at);
const selfCheck = (keys: string[], at: Date, taskId = 1) =>
  push(
    'self_check_recorded',
    selfCheckCorrelationId(taskId),
    { taskId, dismissals: keys.map((key) => ({ key, reason: 'not a real problem' })) },
    at,
  );
const bounce = (taskId: number, createdAt = INSIDE, cause = 'verify_repair') =>
  transitions.push({ taskId, cause, createdAt });
const load = async () => (await loadSelfReviewPanelSummary(SINCE, UNTIL))!;

beforeEach(() => {
  events = [];
  transitions = [];
  broken = false;
  clock = INSIDE;
});

describe('verify bounces', () => {
  test('counts verify_repair transitions in the window and their tasks', async () => {
    bounce(1);
    bounce(1);
    bounce(2);
    bounce(3, BEFORE);
    bounce(4, AFTER);
    bounce(5, INSIDE, 'ci_repair');
    expect(await load()).toMatchObject({ verifyBounces: 3, bouncedTasks: 2 });
  });

  test('no records → every count is zero', async () => {
    expect(await load()).toEqual({
      verifyBounces: 0,
      bouncedTasks: 0,
      fixedFindings: 0,
      fixedTasks: 0,
      droppedByAggregator: 0,
      droppedByEvidence: 0,
      panelRuns: 0,
      aggregationFailed: 0,
      otherFailed: 0,
      unreadable: 0,
    });
  });
});

describe('findings fixed during implementation', () => {
  test('newly resolved and not dismissed → counted, even if the panel ran before', async () => {
    finished('ok', { droppedByAggregator: 9, droppedByEvidence: 9 }, BEFORE);
    resolution(['a', 'b'], INSIDE);
    resolution(['c'], INSIDE, 2);
    expect(await load()).toMatchObject({ fixedFindings: 3, fixedTasks: 2, panelRuns: 0 });
  });

  test('a dismissal in an older self-check record excludes the finding', async () => {
    selfCheck(['a'], BEFORE);
    selfCheck([], INSIDE);
    resolution(['a'], INSIDE);
    expect(await load()).toMatchObject({ fixedFindings: 0, fixedTasks: 0 });
  });

  test("another task's dismissal of the same key does not exclude it", async () => {
    selfCheck(['a'], INSIDE, 2);
    resolution(['a'], INSIDE);
    expect((await load()).fixedFindings).toBe(1);
  });

  test('resolved before the window and still resolved → not counted again', async () => {
    resolution(['a'], BEFORE);
    resolution(['a', 'b'], INSIDE);
    expect((await load()).fixedFindings).toBe(1);
  });

  test('resolved then reopened inside the window → not counted', async () => {
    resolution(['a'], INSIDE);
    resolution([], new Date(INSIDE.getTime() + 1));
    expect((await load()).fixedFindings).toBe(0);
  });

  test('a row exactly at the window start belongs to the window', async () => {
    resolution(['a'], SINCE);
    expect((await load()).fixedFindings).toBe(1);
  });

  test('rows after the window end change nothing', async () => {
    resolution(['a'], INSIDE);
    resolution([], AFTER);
    selfCheck(['a'], AFTER);
    expect((await load()).fixedFindings).toBe(1);
  });
});

describe('panel runs and dropped findings', () => {
  test('merged duplicates are not drops; evidence drops are separate', async () => {
    finished('ok', { merged: 2, droppedByAggregator: 3, droppedByEvidence: 1 });
    expect(await load()).toMatchObject({
      droppedByAggregator: 3,
      droppedByEvidence: 1,
      panelRuns: 1,
    });
  });

  test('a failed bundling adds no drops, other failures are counted apart', async () => {
    finished('aggregation_failed', { droppedByAggregator: 4, droppedByEvidence: 0 });
    finished('timeout', { droppedByAggregator: 0, droppedByEvidence: 0 }, INSIDE, 2);
    finished('model_failed', { droppedByAggregator: 0, droppedByEvidence: 0 }, INSIDE, 3);
    expect(await load()).toMatchObject({
      droppedByAggregator: 0,
      panelRuns: 3,
      aggregationFailed: 1,
      otherFailed: 2,
    });
  });

  test('broken JSON and wrong types are skipped and counted as unreadable', async () => {
    push(PANEL_EVENTS.finished, panelCorrelationId(1), '{broken');
    finished('ok', { droppedByAggregator: '3', droppedByEvidence: 0 });
    push(PANEL_EVENTS.resolution, panelCorrelationId(1), { resolvedKeys: 'a' });
    resolution(['a'], INSIDE);
    push('self_check_recorded', selfCheckCorrelationId(1), 'null');
    expect(await load()).toMatchObject({ unreadable: 4, panelRuns: 0, fixedFindings: 1 });
  });
});

test('rows written by the real writers are counted', async () => {
  const wt = mkdtempSync(join(tmpdir(), 'sr-report-'));
  try {
    writeFileSync(join(wt, 'a.ts'), 'one\ntwo\n');
    const run = () =>
      runSelfReviewForJob(
        7,
        wt,
        // NOTE: A plan with no declared files keeps past-viewpoint lookups off the real DB.
        { acceptanceCriteria: ['c'], taskText: 'T', planContent: '# plan' },
        {
          latest: async (type, id) => {
            const found = events.findLast((e) => e.eventType === type && e.correlationId === id);
            return found ? JSON.parse(found.payload) : null;
          },
          append: async (type, id, payload) => push(type, id, payload),
          loadDiff: async () => '2|+two',
          isOff: async () => false,
          callModel: async (model) =>
            model === getAggregatorModel()
              ? '{"findings":[{"sources":["c1"],"file":"a.ts","line":2,"severity":"major"}]}'
              : '{"findings":[{"summary":"x","perspective":"ordering","file":"a.ts","line":2}]}',
        },
      );
    const [finding] = (await run()).findings;
    writeFileSync(join(wt, 'a.ts'), 'one\ntwo fixed\n');
    await run();
    expect(await load()).toMatchObject({
      panelRuns: 1,
      fixedFindings: 1,
      droppedByAggregator: 3,
      unreadable: 0,
    });

    await saveSelfCheckRecord(
      7,
      {
        runId: 'r',
        rows: [],
        dismissals: [{ key: finding!.key, reason: 'not a real problem' }],
      },
      { ready: true, blockers: [], notes: [] } as unknown as Parameters<
        typeof saveSelfCheckRecord
      >[2],
    );
    expect((await load()).fixedFindings).toBe(0);
  } finally {
    rmSync(wt, { recursive: true, force: true });
  }
});

describe('section text', () => {
  test('lists each count and the notes', async () => {
    bounce(1);
    finished('ok', { droppedByAggregator: 3, droppedByEvidence: 1 });
    resolution(['a'], INSIDE);
    push(PANEL_EVENTS.finished, panelCorrelationId(2), '{broken');
    const md = formatSelfReviewPanelSection(await load());
    expect(md).toContain('## 自己レビューのパネルの効き目');
    expect(md).toContain('| 検証の差し戻し | 1回（1タスク） |');
    expect(md).toContain('| 実装の段階で直した欠陥（この24時間に新しく解消） | 1件（1タスク） |');
    expect(md).toContain('| 束ねるモデルが落とした指摘（重複の統合は含めない） | 3件 |');
    expect(md).toContain('| 根拠の確認で脱落した指摘 | 1件 |');
    expect(md).toContain('| パネルの実行 | 1回 |');
    expect(md).toContain('無関係な変更も含みます');
    expect(md).toContain('読めない記録 1件は数えていません。');
  });

  test('a failed lookup is null and says so', async () => {
    broken = true;
    const summary = await loadSelfReviewPanelSummary(SINCE, UNTIL);
    expect(summary).toBeNull();
    expect(appendSelfReviewPanelSection('body\n', summary)).toBe(
      'body\n\n## 自己レビューのパネルの効き目\n\nパネルの記録を取得できませんでした。',
    );
  });
});
