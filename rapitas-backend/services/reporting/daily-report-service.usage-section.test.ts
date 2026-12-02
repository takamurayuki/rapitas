/**
 * daily-report-service — the usage section reaches the report body, and a
 * failed usage lookup drops only that section (task 1705).
 */
import { beforeEach, describe, expect, test } from 'bun:test';

const support = await import('./daily-report-service.test-support');
const { runDailyReport, resetMocks, createNotificationMock } = support;
const { prisma } = await import('../../config/database');

let down = false;
// The shared support mock has no agentExecution; add one to the same object.
(prisma as unknown as Record<string, unknown>).agentExecution = {
  findMany: async (args: { where: { command?: unknown } }) => {
    if (down) throw new Error('db down');
    // The review-seat query (command equals the review marker) has no rows here.
    if (typeof args.where.command === 'string') return [];
    return [
      {
        command: 'execute',
        status: 'completed',
        output: null,
        modelName: 'gpt-6-astra',
        startedAt: new Date(Date.now() - 3_600_000),
        completedAt: null,
        executionTimeMs: 60_000,
        tokensUsed: 0,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        session: { mode: 'workflow-verifier' },
        agentConfig: { agentType: 'codex' },
      },
    ];
  },
};

const sent = () =>
  createNotificationMock.mock.calls[0]![0] as {
    metadata: { reportMarkdown: string; sections: { usageByRole: unknown } };
  };

beforeEach(() => {
  resetMocks();
  down = false;
});

describe('daily report usage section', () => {
  test('the report body carries the usage table and metadata', async () => {
    await runDailyReport();
    const { reportMarkdown, sections } = sent().metadata;
    expect(reportMarkdown).toContain('## 使用量（直近7日）');
    expect(reportMarkdown).toContain('| verifier | gpt-6-astra | openai | 1 |');
    expect(sections.usageByRole).not.toBeNull();
  });

  test('a failed lookup leaves a one-line note and the rest of the report', async () => {
    down = true;
    expect(await runDailyReport()).toBe(1);
    const { reportMarkdown, sections } = sent().metadata;
    expect(reportMarkdown).toContain('使用量を取得できませんでした');
    expect(reportMarkdown).toContain('デイリーレポート');
    expect(sections.usageByRole).toBeNull();
  });
});
