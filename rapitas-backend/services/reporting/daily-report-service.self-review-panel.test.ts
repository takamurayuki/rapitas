/**
 * daily-report-service — the self-review panel section reaches the report body,
 * survives the AI polish, and a failed lookup does not stop the report
 * (task 1634).
 */
import { beforeEach, describe, expect, test } from 'bun:test';

const support = await import('./daily-report-service.test-support');
const { runDailyReport, resetMocks, setAuxMode, createNotificationMock, callClaudeCliMock } =
  support;
const { transitionFindMany, taskFindMany } = support;
const { prisma } = await import('../../config/database');

type Args = { where: { eventType?: string; cause?: unknown } };
const ROWS: Record<string, Array<Record<string, unknown>>> = {
  self_review_panel_finished: [
    {
      id: 1,
      correlationId: 'self-review-panel-10',
      payload: JSON.stringify({
        status: 'ok',
        stats: { merged: 2, droppedByAggregator: 3, droppedByEvidence: 1 },
      }),
      createdAt: new Date(),
    },
  ],
  self_review_panel_resolution: [
    {
      id: 2,
      correlationId: 'self-review-panel-10',
      payload: JSON.stringify({ resolvedKeys: ['k1', 'k2'] }),
      createdAt: new Date(),
    },
  ],
};

let timelineDown = false;
// The shared support mock has no timelineEvent; add one to the same object.
(prisma as unknown as Record<string, unknown>).timelineEvent = {
  findMany: async ({ where }: Args) => {
    if (timelineDown) throw new Error('db down');
    return ROWS[where.eventType ?? ''] ?? [];
  },
  findFirst: async () => null,
  // Other sections page through queryEvents, which also counts.
  count: async () => 0,
};

const sent = () =>
  createNotificationMock.mock.calls[0]![0] as {
    metadata: { reportMarkdown: string; sections: { selfReviewPanel: unknown } };
  };

beforeEach(() => {
  resetMocks();
  timelineDown = false;
  // Only the bounce query gets rows, so the other transition counts stay clean.
  transitionFindMany.mockImplementation(((args: Args) =>
    Promise.resolve(
      args.where.cause === 'verify_repair' ? [{ taskId: 10 }, { taskId: 10 }, { taskId: 11 }] : [],
    )) as unknown as () => Promise<unknown[]>);
});

function expectCounts(md: string): void {
  expect(md).toContain('## 自己レビューのパネルの効き目');
  expect(md).toContain('| 検証の差し戻し | 3回（2タスク） |');
  expect(md).toContain('| 実装の段階で直した欠陥（この24時間に新しく解消） | 2件（1タスク） |');
  expect(md).toContain('| 束ねるモデルが落とした指摘（重複の統合は含めない） | 3件 |');
  expect(md).toContain('| 根拠の確認で脱落した指摘 | 1件 |');
}

describe('runDailyReport self-review panel section', () => {
  test('the body and the metadata carry the counts', async () => {
    expect(await runDailyReport()).toBe(1);
    expectCounts(sent().metadata.reportMarkdown);
    expect(sent().metadata.sections.selfReviewPanel).toMatchObject({
      verifyBounces: 3,
      fixedFindings: 2,
      droppedByAggregator: 3,
      droppedByEvidence: 1,
    });
  });

  test('the section is appended after the AI-formatted body', async () => {
    setAuxMode('cli');
    // A completed task makes the day non-empty, so the AI polish runs.
    taskFindMany.mockImplementation((() =>
      Promise.resolve([{ id: 1, title: 't', completedAt: new Date() }])) as () => Promise<
      unknown[]
    >);
    expect(await runDailyReport()).toBe(1);
    expect(callClaudeCliMock).toHaveBeenCalled();
    const md = sent().metadata.reportMarkdown;
    expect(md.startsWith('AI整形済みレポート')).toBe(true);
    expectCounts(md);
  });

  test('a failed lookup still ships the report with a note', async () => {
    timelineDown = true;
    expect(await runDailyReport()).toBe(1);
    expect(sent().metadata.reportMarkdown).toContain('パネルの記録を取得できませんでした。');
    expect(sent().metadata.sections.selfReviewPanel).toBeNull();
  });
});
