/**
 * task-fit-apply.test
 *
 * A person's answers reach the task (split, design choices), a failed split
 * leaves it as it was, applying twice changes nothing more, and the recorded
 * judgements can be compared by repair bounces (#1573).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
type Row = Record<string, unknown>;
let description = '';
let nextId = 100;
const filed: Array<{ id: number } & Row> = [];
mock.module('../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => ({ description, themeId: 1, acceptanceCriteria: '["全部やる"]' }),
      findFirst: async (a: { where: { description: { contains: string } } }) =>
        filed.find((t) => String(t.description).includes(a.where.description.contains)) ?? null,
      // Only the original's description is kept; follow-ups get flag updates.
      update: async (a: { where: { id: number }; data: Row }) => {
        if (a.where.id === 7 && typeof a.data.description === 'string') {
          description = a.data.description;
        }
        const follow = filed.find((t) => t.id === a.where.id);
        if (follow) Object.assign(follow, a.data);
      },
    },
    workflowFile: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => null },
  },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const recordTransition = mock(async (_p: { cause: string; metadata: Row }) => undefined);
mock.module('../transition-recorder', () => ({ recordTransition }));
const createTask = mock(async (_db: unknown, input: Row) => {
  const task = { id: nextId++, ...input };
  filed.push(task);
  return task;
});
mock.module('../../task/task-mutations', () => ({ createTask }));
const setPrerequisites = mock(async (_id: number, ids: number[]) => ({ ok: true, ids }));
mock.module('../../task/task-dependencies', () => ({ setPrerequisites }));
const writeTaskCriteria = mock(async (_db: unknown, _input: Row) => ({ ok: true }));
mock.module('../../task/task-criteria-write', () => ({ writeTaskCriteria }));
const {
  applyTaskFitSelections,
  adoptTaskFitRecommendations,
  buildTaskFitAnswerContext,
  withDecisions,
  DECISION_HEADING,
} = await import('./task-fit-apply');
const { extractTaskFit } = await import('./task-fit');
const { summarizeTaskFit } = await import('./task-fit-metrics');
const { applyCriteriaReviewSelection } = await import('../research-criteria-review');
const { TEST_SCOPE_CRITERION, LINE_LIMIT_CRITERION } =
  await import('./auto-split/task-fit-split-parts');
const COMMON = [TEST_SCOPE_CRITERION, LINE_LIMIT_CRITERION];
const part = (title: string) => ({ title, scope: `${title}の範囲`, acceptanceCriteria: [title] });
const STORED = {
  split: [part('芯'), part('表示'), part('検知')],
  openDecisions: [
    {
      id: 'd1',
      summary: '誰が書くか',
      options: [
        { key: 'A', label: '監視役', consequence: '1つになる' },
        { key: 'B', label: '両方', consequence: '' },
      ],
      recommended: 'A',
      recommendedReason: '',
    },
  ],
};
const pick = (questionId: string, selectedKey: string | null) => ({ questionId, selectedKey });
const causes = () => recordTransition.mock.calls.map((c) => c[0].cause);
beforeEach(() => {
  description = '元の説明';
  nextId = 100;
  filed.length = 0;
  for (const m of [recordTransition, createTask, setPrerequisites, writeTaskCriteria]) {
    m.mockClear();
  }
});
describe('split', () => {
  it('files the other parts, makes them wait, then narrows the task', async () => {
    expect(await applyTaskFitSelections(7, STORED, [pick('split', 'split')])).toBe(true);
    expect(filed.map((t) => [t.title, t.themeId, t.parentId])).toEqual([
      ['表示', 1, undefined],
      ['検知', 1, undefined],
    ]);
    expect(setPrerequisites.mock.calls).toEqual([
      [100, [7]],
      [101, [7]],
    ]);
    expect(writeTaskCriteria.mock.calls[0][1].next).toEqual({
      acceptanceCriteria: ['芯', ...COMMON],
    });
    expect(recordTransition.mock.calls[0][0].metadata).toMatchObject({
      before: ['全部やる'],
      followUpTaskIds: [100, 101],
    });
    expect(description).toContain('残りは #100、#101');
  });
  it('files nothing twice when applied again', async () => {
    await applyTaskFitSelections(7, STORED, [pick('split', 'split')]);
    await applyTaskFitSelections(7, STORED, [pick('split', 'split')]);
    expect(createTask).toHaveBeenCalledTimes(2);
    expect(description.match(/- 分割: /g)).toHaveLength(1);
    expect(description.split(DECISION_HEADING)).toHaveLength(2);
  });

  it('leaves the task as it was when filing fails', async () => {
    createTask.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    expect(await applyTaskFitSelections(7, STORED, [pick('split', 'split')])).toBe(false);
    expect(writeTaskCriteria).not.toHaveBeenCalled();
    expect(description).toBe('元の説明');
    expect(causes()).toEqual(['task_fit_split_failed']);
  });

  it('leaves the criteria alone when a dependency is refused, and links it on retry', async () => {
    setPrerequisites.mockImplementationOnce(async () => ({ ok: false, ids: [] }));
    expect(await applyTaskFitSelections(7, STORED, [pick('split', 'split')])).toBe(false);
    expect(writeTaskCriteria).not.toHaveBeenCalled();
    expect(await applyTaskFitSelections(7, STORED, [pick('split', 'split')])).toBe(true);
    expect(filed).toHaveLength(2);
    expect(setPrerequisites.mock.calls[1]).toEqual([100, [7]]);
  });

  it('changes nothing when the person keeps the task whole', async () => {
    expect(await applyTaskFitSelections(7, STORED, [pick('split', 'keep')])).toBe(false);
    expect(createTask).not.toHaveBeenCalled();
    expect(description).toBe('元の説明');
    // The choice is kept on record so the check after the plan does not split it (#1615).
    expect(causes()).toEqual(['task_fit_split_declined']);
  });
});

describe('through the criteria answer', () => {
  const meta = { proposedCriteria: ['書き直した条件'], taskFit: STORED };

  it('lets part 1 win over the chosen rewrite', async () => {
    await applyCriteriaReviewSelection(7, meta, [
      pick('criteria', 'adopt'),
      pick('split', 'split'),
    ]);
    expect(writeTaskCriteria).toHaveBeenCalledTimes(1);
    expect(writeTaskCriteria.mock.calls[0][1].next).toEqual({
      acceptanceCriteria: ['芯', ...COMMON],
    });
  });

  it('after a deferred split: rewrite, then the design choice, then the split', async () => {
    const deferred = {
      proposedCriteria: ['書き直した条件'],
      taskFit: { ...STORED, mode: 'deferred' },
    };
    expect(
      await applyCriteriaReviewSelection(7, deferred, [
        pick('criteria', 'adopt'),
        pick('design:d1', 'A'),
      ]),
    ).toBe(true);
    expect(writeTaskCriteria.mock.calls.map((c) => c[1].next)).toEqual([
      { acceptanceCriteria: ['書き直した条件'] },
      { acceptanceCriteria: ['芯', ...COMMON] },
    ]);
    expect(filed.map((t) => t.title)).toEqual(['表示', '検知']);
    expect(description).toContain('- 誰が書くか: 監視役（1つになる）');
    expect(description).toContain('- 分割: ');
  });

  it('notes a deferred split that fails and leaves the criteria whole', async () => {
    createTask.mockImplementationOnce(async () => {
      throw new Error('db down');
    });
    const deferred = { proposedCriteria: [], taskFit: { ...STORED, mode: 'deferred' } };
    expect(await applyCriteriaReviewSelection(7, deferred, [pick('design:d1', 'A')])).toBe(false);
    expect(writeTaskCriteria).not.toHaveBeenCalled();
    expect(description).toContain('- 分割: 自動の分割に失敗（db down）');
  });

  it('writes the design choice into the description', async () => {
    await applyCriteriaReviewSelection(7, meta, [pick('design:d1', 'A')]);
    expect(description).toContain('- 誰が書くか: 監視役（1つになる）');
  });

  it('writes nothing for a free-text answer or an older question', async () => {
    await applyCriteriaReviewSelection(7, meta, [pick('design:d1', null)]);
    await applyCriteriaReviewSelection(7, {}, [pick('design:d1', 'A')]);
    expect(description).toBe('元の説明');
  });
});

describe('withDecisions', () => {
  it.each(['保存先: DB', 'API: 認証方式', 'Cache: TTL: 方針'])(
    '分割せず旧判断を更新し、再実行でも古い判断を残さない: %s',
    async (summary) => {
      const before = `本文\n\n${DECISION_HEADING}\n- ${summary}: PostgreSQLを使う\n- 別判断: 保持\n\n## 後ろ\n手書き`;
      const expected = `本文\n\n${DECISION_HEADING}\n- 別判断: 保持\n- ${summary.replaceAll(': ', '：')}: SQLiteを使う: 詳細\n\n## 後ろ\n手書き`;
      const updates = [{ summary, text: 'SQLiteを使う: 詳細' }];
      expect(withDecisions(before, updates)).toBe(expected);
      expect(withDecisions(expected, updates)).toBe(expected);
      const decision = { ...STORED.openDecisions[0], summary };
      decision.options = decision.options.map((o) => ({
        ...o,
        label: updates[0].text,
        consequence: '',
      }));
      const fit = {
        ...extractTaskFit('```json task-fit\n{"plannedFiles":["x.ts"]}\n```')!,
        openDecisions: [decision],
      };
      description = before;
      await applyTaskFitSelections(7, fit, [pick('design:d1', 'A')]);
      expect(description).toBe(expected);
      description = before;
      await adoptTaskFitRecommendations(7, fit);
      expect(description).toBe(expected);
      await adoptTaskFitRecommendations(7, fit);
      expect(description).toBe(expected);
      expect(createTask).not.toHaveBeenCalled();
    },
  );
  it('replaces a question’s line, keeps the others and the later sections', () => {
    const before = `本文\n\n${DECISION_HEADING}\n- a: 古い\n- b: 残る\n\n## 後ろ\nx`;
    const after = withDecisions(before, [{ summary: 'a', text: '新しい' }]);
    expect(after).toBe(`本文\n\n${DECISION_HEADING}\n- b: 残る\n- a: 新しい\n\n## 後ろ\nx`);
  });
});

describe('the planner context', () => {
  const db = (cause: string, metadata: object) => ({
    workflowTransition: {
      findFirst: async () => ({ cause, metadata: JSON.stringify(metadata) }),
    },
  });
  const body = async () => '# 確認\n\n```json:options\n{}\n```\n\n## 回答\n監視役だけにする';

  it('carries a free-text answer to the planner', async () => {
    const ctx = await buildTaskFitAnswerContext(
      db('criteria_review_question', { taskFit: STORED }),
      7,
      'ja',
      body,
    );
    expect(ctx).toContain('監視役だけにする');
    expect(ctx).not.toContain('json:options');
  });

  it('stays empty for other questions, unanswered ones and read errors', async () => {
    const fit = db('criteria_review_question', { taskFit: STORED });
    expect(await buildTaskFitAnswerContext(db('file_saved:question', {}), 7, 'ja', body)).toBe('');
    expect(await buildTaskFitAnswerContext(db('criteria_review_question', {}), 7, 'ja', body)).toBe(
      '',
    );
    expect(await buildTaskFitAnswerContext(fit, 7, 'ja', async () => '# 未回答')).toBe('');
    expect(
      await buildTaskFitAnswerContext(fit, 7, 'ja', async () => {
        throw new Error('x');
      }),
    ).toBe('');
  });
});

describe('metrics', () => {
  const judged = (taskId: number, result: string, plannedFileCount: number | null) => ({
    taskId,
    cause: 'task_fit_judged',
    metadata: JSON.stringify({ result, plannedFileCount }),
  });
  const bounce = (taskId: number, cause = 'verify_repair') => ({ taskId, cause, metadata: null });

  it('compares bounces by result and size, counting a task once', async () => {
    const rows = [
      judged(1, 'passed', 30),
      judged(1, 'stopped', 30),
      bounce(1),
      bounce(1, 'ci_repair'),
      judged(2, 'passed', 12),
      judged(3, 'passed', 5),
      bounce(3),
      judged(4, 'unjudged', null),
      bounce(9),
    ];
    const groups = await summarizeTaskFit({ workflowTransition: { findMany: async () => rows } });
    expect(groups).toEqual([
      { result: 'passed', size: '<=12', tasks: 2, bounces: 1, average: 0.5 },
      { result: 'stopped', size: '>=13', tasks: 1, bounces: 2, average: 2 },
      { result: 'unjudged', size: 'unknown', tasks: 1, bounces: 0, average: 0 },
    ]);
  });
});
