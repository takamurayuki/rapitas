/**
 * daily-report-service.tier-relief テスト
 *
 * task 1589: 毎朝の日次レポート（runDailyReport）が、検証の格の記録を読んで
 * 本文に「検証の格の緩和」の節を出し、standard の合格が30件を超えていれば
 * 格ごとの比較を別の通知で1回出すことを固定する。記録が読めなくてもレポート
 * は出る。
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import { join } from 'path';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';

process.env.RAPITAS_DATA_DIR = mkdtempSync(join(tmpdir(), 'rapitas-daily-tier-test-'));

let verdictRows: Array<{ payload: string; createdAt: Date }> | null = [];
const empty = async () => [] as unknown[];
mock.module('../../config/database', () => ({
  prisma: {
    notification: { findFirst: async () => null, count: async () => 0 },
    task: { findMany: empty },
    gitHubPullRequest: { findMany: empty },
    knowledgeEntry: { findMany: empty },
    decisionLog: { findMany: empty },
    themeAutoRun: { findMany: empty },
    workflowTransition: { findMany: empty },
    timelineEvent: {
      findMany: async (a: { where: { eventType: string } }) => {
        if (a.where.eventType !== 'verifier_tier_verdict') return [];
        if (!verdictRows) throw new Error('db down');
        return verdictRows;
      },
      findFirst: async () => null,
    },
  },
}));
const createNotification = mock(async (p: Record<string, unknown>) => ({ id: 1, ...p }));
mock.module('../communication/notification-service', () => ({ createNotification }));
mock.module('../memory/timeline', () => ({ appendEvent: async () => ({ id: 1 }) }));
mock.module('../../utils/ai-client', () => ({
  getAuxAiMode: () => 'off',
  callClaudeCli: async () => ({ content: '' }),
  getApiKeyForProvider: async () => null,
}));

const { runDailyReport } = await import('./daily-report-service');

const standardPasses = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    payload: JSON.stringify({
      taskId: 500 + i,
      verifySha256: `sha-${i}`,
      verifierTier: 'standard',
      belowTier: i < 3,
      relieved: i < 3,
      proceeded: true,
    }),
    createdAt: new Date(2026, 10, 27),
  }));

beforeEach(() => {
  createNotification.mockClear();
});

test('日次レポートの本文に格の集計が出て、31件目で比較の通知が1回出る', async () => {
  verdictRows = standardPasses(31);
  expect(await runDailyReport()).toBe(1);
  expect(createNotification).toHaveBeenCalledTimes(2);
  const [report, comparison] = createNotification.mock.calls.map((c) => c[0]);
  const md = (report.metadata as { reportMarkdown: string }).reportMarkdown;
  expect(md).toContain('## 検証の格の緩和');
  expect(md).toContain('- 格が下で進めた回: 3（うち後で問題あり 0）');
  expect(md).toContain('- standard の合格: 31');
  expect(comparison.title).toContain('検証の格の比較');
  expect(comparison.message).toContain('standard 0/31');
});

test('30件なら比較の通知は出さない', async () => {
  verdictRows = standardPasses(30);
  await runDailyReport();
  expect(createNotification).toHaveBeenCalledTimes(1);
});

test('記録が読めなくてもレポートは出る（節は出ない）', async () => {
  verdictRows = null;
  expect(await runDailyReport()).toBe(1);
  const md = (createNotification.mock.calls[0][0].metadata as { reportMarkdown: string })
    .reportMarkdown;
  expect(md).not.toContain('検証の格の緩和');
});
