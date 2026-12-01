/**
 * watch-metrics-report.test
 *
 * runDailyReport ships the watch-numbers section, and still ships the report
 * when some of its sources cannot be read (task 1651).
 */
import { beforeEach, describe, expect, it } from 'bun:test';
// The shared prisma mock has neither `theme` nor `juryReviewRun`, so the CI and
// review lookups fail here and no real gh is started.
import {
  createNotificationMock,
  resetMocks,
  runDailyReport,
} from '../daily-report-service.test-support';

beforeEach(resetMocks);

describe('runDailyReport — watch numbers', () => {
  it('ships the section beside the existing ones when sources are unreadable', async () => {
    expect(await runDailyReport()).toBe(1);
    const params = createNotificationMock.mock.calls[0]![0] as {
      metadata: {
        reportMarkdown: string;
        counts: Record<string, number>;
        sections: { watchMetrics: { ci: unknown; jury: unknown; completed: number[] } };
      };
    };
    const markdown = params.metadata.reportMarkdown;
    expect(markdown).toContain('## 完了タスク (0件)');
    expect(markdown).toContain('## 知識の質');
    expect(markdown.indexOf('## 見張る数字')).toBeGreaterThan(markdown.indexOf('## 知識の質'));
    expect(markdown).toContain('| 差分レビューの不合格の割合 | 取得できず | 取得できず |');
    expect(markdown).toContain('| 完了の件数 | 0件 | 0件 |');
    expect(params.metadata.sections.watchMetrics.ci).toBeNull();
    expect(params.metadata.sections.watchMetrics.jury).toBeNull();
    expect(params.metadata.sections.watchMetrics.completed).toEqual([0, 0, 0, 0]);
    expect(Object.keys(params.metadata.counts)).toEqual([
      'completed',
      'mergedPrs',
      'concerns',
      'decisions',
      'restarts',
      'interventions',
    ]);
  });
});
