/**
 * watch-metrics-section.test
 *
 * The "watch numbers" section (task 1651): seven numbers for the last and the
 * previous 24h, and one unreadable source blanking only its own rows.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const HOUR = 3_600_000;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR);

let tasks: unknown[] = [];
let transitions: unknown[] = [];
let juryRows: unknown[] = [];
const taskFindMany = mock(async (_args?: unknown) => tasks);
const transitionFindMany = mock(async (_args?: unknown) => transitions);
const juryFindMany = mock(async (_args?: unknown) => juryRows);

mock.module('../../../config/database', () => ({
  prisma: {
    task: { findMany: taskFindMany },
    workflowTransition: { findMany: transitionFindMany },
    juryReviewRun: { findMany: juryFindMany },
    theme: { findMany: mock(async () => []) },
  },
}));

const { loadWatchMetrics, formatWatchMetricsSection, appendWatchMetricsSection } =
  await import('./index');
const { REQUIRED_WORKFLOWS } = await import('./watch-metrics-ci-gh');

const ciRun = (id: number, conclusion: string, h: number) => ({
  databaseId: id,
  headSha: `sha${id}`,
  displayTitle: 'Merge pull request #1 from o/feature/t1-a',
  conclusion,
  status: 'completed',
  createdAt: hoursAgo(h).toISOString(),
  updatedAt: hoursAgo(h).toISOString(),
  attempt: 1,
});
const ciDeps = {
  resolveRepo: async () => '/repo',
  listRuns: async (_cwd: string, workflow: string) =>
    workflow === REQUIRED_WORKFLOWS[0]!.name
      ? [ciRun(1, 'success', 90), ciRun(2, 'failure', 3), ciRun(3, 'success', 1)]
      : [ciRun(4, 'success', 90)],
  viewAttempt: async () => null,
  commitPulls: async () => [],
};

const row = (line: string, section: string) =>
  section.split('\n').find((l) => l.startsWith(`| ${line} |`)) ?? '';

beforeEach(() => {
  tasks = [
    { id: 1, status: 'done', completedAt: hoursAgo(1), workflowStatus: 'completed' },
    { id: 2, status: 'done', completedAt: hoursAgo(2), workflowStatus: 'completed' },
    { id: 3, status: 'done', completedAt: hoursAgo(30), workflowStatus: 'completed' },
    // Held by auto-merge: still verify_done, so it is not a completion.
    { id: 4, status: 'in-progress', completedAt: null, workflowStatus: 'verify_done' },
  ];
  const t = (over: Record<string, unknown>) => ({
    id: 1,
    taskId: 1,
    fromStatus: 'in_progress',
    toStatus: 'in_progress',
    actor: 'system',
    cause: 'auto_advance',
    createdAt: hoursAgo(5),
    ...over,
  });
  transitions = [
    t({ cause: 'verify_repair' }),
    t({ cause: 'ci_repair' }),
    t({ cause: 'verify_repair', createdAt: hoursAgo(30) }),
    t({ actor: 'user', cause: 'task_retried' }),
    t({ taskId: 4, fromStatus: 'completed', toStatus: 'completed', cause: 'auto_merge_blocked' }),
    t({ toStatus: 'awaiting_question', createdAt: hoursAgo(8) }),
    t({ fromStatus: 'awaiting_question', createdAt: hoursAgo(6) }),
  ];
  juryRows = [
    { status: 'applied', verdict: 'fail', finishedAt: hoursAgo(1) },
    { status: 'applied', verdict: 'pass', finishedAt: hoursAgo(1) },
  ];
  juryFindMany.mockImplementation(async () => juryRows);
  taskFindMany.mockImplementation(async () => tasks);
});

describe('watch numbers section', () => {
  it('shows the seven numbers for the last and the previous 24h with breakdowns', async () => {
    const section = formatWatchMetricsSection(await loadWatchMetrics(NOW, { ciDeps }));
    expect(section.startsWith('## 見張る数字')).toBe(true);
    expect(section).toContain('| 数字 | 直近24時間 | 前の24時間 | 印 |');
    expect(row('完了の件数', section)).toContain('| 2件 | 1件 |');
    expect(row('完了1件あたりの差し戻し', section)).toContain(
      '| 1.00件（差し戻し2件） | 1.00件（差し戻し1件） |',
    );
    expect(row('人の判断待ち', section)).toContain('| 2.0時間（1件） | 0.0時間（0件） |');
    expect(row('develop の必須 CI が赤の時間', section)).toContain('| 2.0時間 | 0.0時間 |');
    expect(row('監督の手作業', section)).toContain('| 1回 | 0回 |');
    expect(row('差分レビューの不合格の割合', section)).toContain('| 50.0%（1/2件） | 対象なし |');
    expect(row('develop の必須の検査が赤くなった回数', section)).toContain('| 1回 | 0回 |');
    expect(row('verify_repair', section)).toContain('| 1件 | 1件 |');
    expect(row('再試行・停止', section)).toContain('| 1回 | 0回 |');
    expect(row('エージェントの PR', section)).toContain('| 1回 | 0回 |');
    expect(section).toContain('タスクの外の操作は記録がないため数えていません');
    expect(section).toContain('推定です');
  });

  it('marks only the number that got worse three days in a row', async () => {
    tasks = [
      { id: 1, status: 'done', completedAt: hoursAgo(1) },
      ...[25, 26].map((h) => ({ id: h, status: 'done', completedAt: hoursAgo(h) })),
      ...[49, 50, 51].map((h) => ({ id: h, status: 'done', completedAt: hoursAgo(h) })),
      ...[73, 74, 75, 76].map((h) => ({ id: h, status: 'done', completedAt: hoursAgo(h) })),
    ];
    const section = formatWatchMetricsSection(await loadWatchMetrics(NOW, { ciDeps }));
    expect(row('完了の件数', section)).toContain('3日連続で悪化（見直し候補）');
    expect(row('監督の手作業', section)).not.toContain('悪化');
  });

  it('blanks only the review rate when the review lookup fails', async () => {
    juryFindMany.mockImplementation(async () => {
      throw new Error('db down');
    });
    const section = formatWatchMetricsSection(await loadWatchMetrics(NOW, { ciDeps }));
    expect(row('差分レビューの不合格の割合', section)).toContain('| 取得できず | 取得できず |');
    expect(row('完了の件数', section)).toContain('| 2件 | 1件 |');
    expect(row('develop の必須 CI が赤の時間', section)).toContain('| 2.0時間 |');
  });

  it('blanks only the two CI rows when gh fails', async () => {
    const broken = { ...ciDeps, listRuns: async () => null };
    const section = formatWatchMetricsSection(await loadWatchMetrics(NOW, { ciDeps: broken }));
    expect(row('develop の必須 CI が赤の時間', section)).toContain('| 取得できず | 取得できず |');
    expect(row('develop の必須の検査が赤くなった回数', section)).toContain('| 取得できず |');
    expect(row('エージェントの PR', section)).toContain('| 取得できず |');
    expect(row('監督の手作業', section)).toContain('| 1回 | 0回 |');
  });

  it('blanks only the transition-based numbers when transitions cannot be read', async () => {
    transitionFindMany.mockImplementationOnce(async () => transitions); // bounces
    transitionFindMany.mockImplementationOnce(async () => transitions); // human wait
    transitionFindMany.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    const section = formatWatchMetricsSection(await loadWatchMetrics(NOW, { ciDeps }));
    expect(row('監督の手作業', section)).toContain('| 取得できず | 取得できず |');
    expect(row('再試行・停止', section)).toContain('| 取得できず | 取得できず |');
    expect(row('人の判断待ち', section)).toContain('| 2.0時間（1件） |');
    expect(row('完了の件数', section)).toContain('| 2件 | 1件 |');
  });

  it('keeps the bounce count when completions cannot be read', async () => {
    taskFindMany.mockImplementation(async () => {
      throw new Error('db down');
    });
    const section = formatWatchMetricsSection(await loadWatchMetrics(NOW, { ciDeps }));
    expect(row('完了の件数', section)).toContain('| 取得できず | 取得できず |');
    expect(row('完了1件あたりの差し戻し', section)).toContain('取得できず（差し戻し2件）');
    expect(row('verify_repair', section)).toContain('| 1件 | 1件 |');
  });

  it('says the ratio cannot be computed with no completion', async () => {
    tasks = [];
    const section = formatWatchMetricsSection(await loadWatchMetrics(NOW, { ciDeps }));
    expect(row('完了1件あたりの差し戻し', section)).toContain('算出できず（差し戻し2件）');
  });

  it('appends below the existing body', async () => {
    const metrics = await loadWatchMetrics(NOW, { ciDeps });
    expect(appendWatchMetricsSection('本文\n\n', metrics)).toStartWith('本文\n\n## 見張る数字');
  });
});
