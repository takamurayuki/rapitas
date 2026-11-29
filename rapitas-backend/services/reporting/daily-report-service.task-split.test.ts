/**
 * daily-report-service — the task split section reaches the report body and
 * survives the AI polish (task 1616).
 */
import { beforeEach, describe, expect, test } from 'bun:test';

const support = await import('./daily-report-service.test-support');
const { runDailyReport, resetMocks, setAuxMode, createNotificationMock, callClaudeCliMock } =
  support;
const { transitionFindMany } = support;

const SPLIT_ROWS = [
  {
    taskId: 10,
    cause: 'task_fit_split_applied',
    metadata: JSON.stringify({ followUpTaskIds: [20, 21] }),
    createdAt: new Date(1),
  },
  {
    taskId: 12,
    cause: 'task_fit_judged',
    metadata: JSON.stringify({
      result: 'kept',
      keepReason: 'single_purpose_large',
      keepReasonText: '目的は1つ',
    }),
    createdAt: new Date(2),
  },
  {
    taskId: 13,
    cause: 'task_fit_judged',
    metadata: JSON.stringify({ result: 'passed' }),
    createdAt: new Date(3),
  },
];

type SplitQuery = { where?: { cause?: { in?: string[] } } };
const isSplitQuery = (args: unknown) =>
  (args as SplitQuery | undefined)?.where?.cause?.in?.includes('task_fit_judged') ?? false;

const sent = () =>
  createNotificationMock.mock.calls[0]![0] as {
    metadata: { reportMarkdown: string; sections: { taskSplit: unknown } };
  };

beforeEach(() => {
  resetMocks();
  // Only the split query gets the split rows, so the plan-critic count stays clean.
  transitionFindMany.mockImplementation(((args: unknown) =>
    Promise.resolve(isSplitQuery(args) ? SPLIT_ROWS : [])) as () => Promise<unknown[]>);
});

describe('runDailyReport task split section', () => {
  test('the body carries the split counts and the kept reasons', async () => {
    expect(await runDailyReport()).toBe(1);
    const md = sent().metadata.reportMarkdown;
    expect(md).toContain('## タスクの分割');
    expect(md).toContain('分割した元タスク 1件（#10）');
    expect(md).toContain('起票した後続タスク 2件（#20、#21）');
    expect(md).toContain('| 目的は1つで大きい（single_purpose_large） | 1 | #12 | 目的は1つ |');
    expect(md).toContain('閾値未満: 1件');
    expect(md).toContain('人の回答による見送り');
    expect(sent().metadata.sections.taskSplit).toMatchObject({
      splitTaskIds: [10],
      followUpTaskIds: [20, 21],
    });
  });

  test('the section is appended after the AI-formatted body', async () => {
    setAuxMode('cli');
    // A completed task makes the day non-empty, so the AI polish runs.
    support.taskFindMany.mockImplementation((() =>
      Promise.resolve([{ id: 1, title: 't', completedAt: new Date() }])) as () => Promise<
      unknown[]
    >);
    expect(await runDailyReport()).toBe(1);
    expect(callClaudeCliMock).toHaveBeenCalled();
    const md = sent().metadata.reportMarkdown;
    expect(md.startsWith('AI整形済みレポート')).toBe(true);
    expect(md).toContain('分割した元タスク 1件（#10）');
  });

  test('a failed lookup still ships the report with a note', async () => {
    transitionFindMany.mockImplementation((() =>
      Promise.reject(new Error('db down'))) as () => Promise<unknown[]>);
    expect(await runDailyReport()).toBe(1);
    expect(sent().metadata.reportMarkdown).toContain('分割の記録を取得できませんでした。');
    expect(sent().metadata.sections.taskSplit).toBeNull();
  });
});
