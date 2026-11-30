import { describe, expect, mock, test } from 'bun:test';
import { listDecisions } from '../decision-inbox';
import { countDecisionRecords } from '../decision-inbox-count';
import { fakeInboxStore, openPr, prCandidate, questionBody } from './decision-inbox-fakes';

mock.module('../../../config/database', () => ({ prisma: {} }));
const { createPrismaInboxStore } = await import('../decision-inbox-prisma-store');

function countedStore() {
  const taskCount = mock(async (_args: unknown) => 1);
  const questionCount = mock(async (_args: unknown) => 1);
  const prCount = mock(async (_args: { where: { OR: unknown[] } }) => 1);
  const unexpectedRead = mock(async () => {
    throw new Error('集計で findMany を使用した');
  });
  const db = {
    task: { count: taskCount },
    workflowFile: { count: questionCount, findMany: unexpectedRead },
    gitHubPullRequest: { count: prCount, findMany: unexpectedRead },
  };
  const counts = createPrismaInboxStore(db as never);
  const store = {
    ...counts,
    findHaltedTasks: async () => [
      { id: 1, title: '費用停止', haltReason: 'budget_cost_exceeded' },
      { id: 2, title: '時間停止', haltReason: 'budget_time_exceeded' },
    ],
    findSecurityTitledTasks: async () => [
      { id: 3, title: '[Security] 認証' },
      { id: 4, title: '[security] 対象外' },
    ],
    findAwaitingQuestions: async () => [
      {
        taskId: 5,
        title: '認証仕様',
        content: questionBody(
          [
            { options: [{ key: 'A', mutatesGate: true }] },
            { options: [{ key: 'A', requiresOperatorAction: true }] },
          ],
          '## 質問1 認証',
        ),
      },
      { taskId: 6, title: '通常', content: questionBody([{ options: [{ key: 'A' }] }]) },
    ],
    findOpenPrCandidates: async () => [
      prCandidate({ taskId: 7, prNumber: 10 }),
      prCandidate({ taskId: 7, prNumber: 10 }),
      prCandidate({ taskId: 8, prNumber: 11 }),
    ],
  };
  return { store, counts, taskCount, questionCount, prCount, unexpectedRead };
}

describe('分類した元レコードの DB count', () => {
  test('掲載数が異なる元レコードを混ぜず、存在するレコードだけを重み付きで数える', async () => {
    const count = mock(async (ids: number[]) => (ids.includes(1) ? 1 : 0));
    expect(await countDecisionRecords([1, 1, 2, 3, 3, 3], (id) => id, count)).toBe(2);
    expect(count.mock.calls).toEqual([[[1]], [[2]], [[3]]]);
  });

  test('後続バッチのDB障害で部分的な集計結果を返さない', async () => {
    const count = mock(async () => 200)
      .mockResolvedValueOnce(200)
      .mockRejectedValueOnce(new Error('DB障害'));
    const ids = Array.from({ length: 201 }, (_, i) => i);
    await expect(countDecisionRecords(ids, (id) => id, count)).rejects.toThrow('DB障害');
    expect(count).toHaveBeenCalledTimes(2);
  });
  test('一覧の全4種類をDB countで集計し、非該当IDと重複経路を除く', async () => {
    const { store, taskCount, questionCount, prCount, unexpectedRead } = countedStore();
    const list = await listDecisions(store, async (pr) =>
      openPr(pr.prNumber === 10 ? ['.husky/check'] : ['src/plain.ts']),
    );
    expect(list.counts).toEqual({
      protectedPathPr: 1,
      specDecision: 2,
      securitySpec: 2,
      budgetHalt: 1,
    });
    expect(questionCount.mock.calls).toEqual([
      [{ where: { fileType: 'question', taskId: { in: [5] } } }],
      [{ where: { fileType: 'question', taskId: { in: [5] } } }],
    ]);
    expect(prCount).toHaveBeenCalledWith({
      where: { state: 'open', OR: [{ integrationId: 1, prNumber: 10 }] },
    });
    expect(taskCount.mock.calls).toEqual([
      [{ where: { id: { in: [3] } } }],
      [{ where: { id: { in: [1] } } }],
    ]);
    expect(unexpectedRead).not.toHaveBeenCalled();
  });

  test('DB count失敗を0件として返さず一覧取得を失敗させる', async () => {
    const { store, questionCount } = countedStore();
    questionCount.mockRejectedValue(new Error('件数取得失敗'));
    await expect(listDecisions(store, async () => openPr([]))).rejects.toThrow('件数取得失敗');
  });

  test('空集合はDBを読まず全件数0となる', async () => {
    const { counts, taskCount, questionCount, prCount } = countedStore();
    const store = {
      ...fakeInboxStore(),
      countTasksById: counts.countTasksById,
      countQuestionItems: (ids: number[]) => counts.countQuestionItems(ids),
      countOpenPrs: counts.countOpenPrs,
    };
    expect((await listDecisions(store, async () => openPr([]))).counts).toEqual({
      protectedPathPr: 0,
      specDecision: 0,
      securitySpec: 0,
      budgetHalt: 0,
    });
    expect(taskCount).not.toHaveBeenCalled();
    expect(questionCount).not.toHaveBeenCalled();
    expect(prCount).not.toHaveBeenCalled();
  });

  test('同じPRが別タスクの判断となる場合はDB件数に掲載数を反映する', async () => {
    const { counts, prCount } = countedStore();
    const pr = { integrationId: 1, prNumber: 10 };
    expect(await counts.countOpenPrs([pr, pr])).toBe(2);
    expect(prCount).toHaveBeenCalledTimes(1);
    expect(prCount).toHaveBeenCalledWith({ where: { state: 'open', OR: [pr] } });
    prCount.mockResolvedValue(0);
    expect(await counts.countOpenPrs([pr, pr])).toBe(0);
  });

  test('表示上限外の質問も数え、消えた質問ファイルは加算しない', async () => {
    const { counts, questionCount } = countedStore();
    const many = Array.from({ length: 201 }, () => ({
      options: [{ key: 'A', mutatesGate: true }],
    }));
    const store = fakeInboxStore({
      findAwaitingQuestions: async () => [
        { taskId: 5, title: '質問', content: questionBody(many) },
      ],
      countQuestionItems: counts.countQuestionItems,
    });
    const list = await listDecisions(store, async () => openPr([]));
    expect(list.items).toHaveLength(200);
    expect(list.counts.specDecision).toBe(201);
    questionCount.mockResolvedValue(0);
    expect((await listDecisions(store, async () => openPr([]))).counts.specDecision).toBe(0);
  });

  test.each([200, 201])('%i件のPRを有限サイズのcountへ分割する', async (size) => {
    const { counts, prCount } = countedStore();
    prCount.mockImplementation(async (args: { where: { OR: unknown[] } }) => args.where.OR.length);
    const prs = Array.from({ length: size }, (_, i) => ({ integrationId: i + 1, prNumber: 10 }));
    expect(await counts.countOpenPrs(prs)).toBe(size);
    expect(prCount).toHaveBeenCalledTimes(Math.ceil(size / 200));
    expect(prCount.mock.calls[0]?.[0]).toEqual({ where: { state: 'open', OR: prs.slice(0, 200) } });
  });
});
