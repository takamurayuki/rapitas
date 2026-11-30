/**
 * viewpoint-daily.test — the morning report carries the viewpoint counts and
 * still ships when they cannot be read (task 1586, acceptance 3).
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  fakeClock,
  resetFakeTimeline,
} from '../../../workflow/self-verify-miss/timeline-fake.fixture';

const support = await import('../../../reporting/daily-report-service.test-support');
const { runDailyReport, resetMocks, setAuxMode, createNotificationMock, transitionFindMany } =
  support;

const markdown = () => {
  const call = createNotificationMock.mock.calls[0]![0] as { metadata: { reportMarkdown: string } };
  return call.metadata.reportMarkdown;
};

const bounce = {
  id: 1,
  taskId: 9,
  cause: 'verify_repair',
  metadata: JSON.stringify({ reason: 'テストがない' }),
  createdAt: new Date(Date.now() - 3_600_000),
};

beforeEach(() => {
  resetMocks();
  resetFakeTimeline();
  fakeClock.now = new Date(Date.now() - 3_600_000);
  transitionFindMany.mockImplementation((async (args?: {
    where?: { cause?: { in?: string[] } };
  }) =>
    args?.where?.cause?.in?.includes('requirement_evidence_replan') ? [bounce] : []) as never);
});

describe('runDailyReport past viewpoints', () => {
  test('the counts are appended after the AI-formatted body', async () => {
    setAuxMode('cli');
    expect(await runDailyReport()).toBe(1);
    const md = markdown();
    expect(md).toContain('## 過去に指摘された観点');
    expect(md).toContain('| テストの不足と失敗 | 1 | 0 | 0/0 |');
    expect(md.indexOf('## 過去に指摘された観点')).toBeGreaterThan(
      md.indexOf('## 自己検証の見落とし'),
    );
  });

  test('an unreadable ledger still ships the report', async () => {
    transitionFindMany.mockImplementation((async (args?: { where?: { cause?: unknown } }) => {
      if (args?.where?.cause) throw new Error('db down');
      return [];
    }) as never);
    expect(await runDailyReport()).toBe(1);
    expect(markdown()).toContain('観点の記録を集計できませんでした');
  });
});
