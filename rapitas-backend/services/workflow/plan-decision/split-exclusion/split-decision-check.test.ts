/** 分割で継承した判断だけを点検する。親と後続のDB行を共存させ、回答の記録順も確認する。 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { aiClientStub } from '../../../../tests/helpers/ai-client-stub';
import {
  add,
  DECISIONS,
  files,
  fileTask,
  FIRST,
  HUMAN,
  NOBODY,
  ORIGINAL_DESCRIPTION,
  PARENT,
  part,
  PLAIN_ANSWER,
  prisma,
  RESEARCH,
  resetDb,
  SECOND,
  SUPPLEMENT,
  tasks,
  UI_ANSWER,
  type Row,
} from './split-decision-fixtures';

let dropSplitRecord = false;

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../config', () => ({ prisma }));
mock.module('../../../../config/database', () => ({ prisma }));
mock.module('../../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../transition-recorder', () => ({
  recordTransition: async (p: { taskId: number; cause: string; metadata: Row }) => {
    if (dropSplitRecord && p.cause === 'task_fit_split_applied') return undefined;
    add(p.taskId, p.cause, p.metadata);
  },
}));
mock.module('../../../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
}));
mock.module('../../../task/task-mutations', () => ({
  createTask: async (_db: unknown, input: Row) => fileTask(input),
}));
mock.module('../../../task/task-dependencies', () => ({
  setPrerequisites: async () => ({ ok: true }),
}));

// The judge reports a conflict only when the decision under test was sent to it.
const PLAN_QUOTE = '決定とは違う方式をここで採る';
let target = '';
const sendAIMessage = mock(async (options: { messages: { content: string }[] }) => {
  const decisions = options.messages[0].content.split('# 計画')[0];
  const block = decisions.split(/^### /m).find((b) => b.includes(target));
  const conflicts = block
    ? [
        {
          decisionId: block.split(/\s/)[0],
          decisionQuote: target,
          planQuote: PLAN_QUOTE,
          kind: 'different_approach',
          reason: 'r',
        },
      ]
    : [];
  return { content: JSON.stringify({ conflicts }), tokensUsed: 1 };
});
mock.module('../../../../utils/ai-client', () =>
  aiClientStub({ sendAIMessage: sendAIMessage as never }),
);

const { collectOperatorDecisions } = await import('../operator-decisions');
const { evaluatePlanDecisions } = await import('../plan-decision-gate');
const { runTaskFitSplit } = await import('../../task-fit/auto-split/task-fit-split');
const { applyTaskFitSelections, adoptTaskFitRecommendations } =
  await import('../../task-fit/task-fit-apply');
const { extractTaskFit } = await import('../../task-fit/task-fit');

const split = () => runTaskFitSplit(PARENT, [part('p1'), part('p2'), part('p3')]);
const texts = async (id: number) =>
  (await collectOperatorDecisions(id)).map((d) => `${d.context ?? ''}\n${d.text}`).join('\n');
const status = async (id: number, quoted: string) => {
  target = quoted;
  files.set(`${id}:plan`, `# 計画\n${PLAN_QUOTE}\n（${id} / ${quoted.length}）`);
  return (await evaluatePlanDecisions(id)).status;
};
const parsed = () => extractTaskFit(RESEARCH)!.openDecisions;
const ask = (openDecisions = parsed()) =>
  add(
    PARENT,
    'criteria_review_question',
    { taskFit: { openDecisions, split: [] } },
    'awaiting_question',
  );
const answer = (text: string, excerpt = '') =>
  add(PARENT, 'question_resolved', { operatorAnswer: { answer: text, questionExcerpt: excerpt } });
const selections = DECISIONS.map((d) => ({ questionId: `design:${d.id}`, selectedKey: 'A' }));
const writeAnswered = () =>
  applyTaskFitSelections(PARENT, { split: [], openDecisions: parsed() }, selections);

beforeEach(() => {
  resetDb();
  dropSplitRecord = false;
  sendAIMessage.mockClear();
  tasks.set(PARENT, {
    id: PARENT,
    title: '知識',
    description: ORIGINAL_DESCRIPTION,
    acceptanceCriteria: '["p1 が通る"]',
    themeId: 1,
    autoRunExcluded: false,
    parentId: null,
  });
  files.set(`${PARENT}:research`, RESEARCH);
});

describe('decisions checked for each part of a split', () => {
  it('A: follow-ups are not stopped by a decision of another part', async () => {
    await adoptTaskFitRecommendations(PARENT, extractTaskFit(RESEARCH)!);
    const result = await split();
    expect(result.followUpTaskIds).toEqual([100, 101]);
    for (const [i, id] of result.followUpTaskIds.entries()) {
      expect(tasks.get(id)!.parentId).toBeNull();
      expect(String(tasks.get(id)!.description).split('\n')[0]).toBe(`分割元: #7 / ${i + 2}`);
      expect(await texts(id)).not.toContain(FIRST);
      expect(await texts(id)).not.toContain(NOBODY);
      expect(await status(id, FIRST)).toBe('pass');
    }
    expect(await texts(101)).not.toContain(SECOND);
  });

  it.each(['否定行の片付け方', '保存先: DB', 'API: 認証方式', 'Cache: TTL: 方針'])(
    'B: 関連する部に旧判断を継承し、反する計画を止める: %s',
    async (summary) => {
      const decisions = parsed();
      decisions[1].summary = summary;
      files.set(
        `${PARENT}:research`,
        '```json task-fit\n' +
          JSON.stringify({ plannedFiles: ['x.ts'], openDecisions: decisions }) +
          '\n```',
      );
      tasks.get(PARENT)!.description =
        `${ORIGINAL_DESCRIPTION}\n\n## 決定事項（調査の判定）\n- ${summary}: ${SECOND}`;
      await split();
      expect(await texts(100)).toContain(`${summary.replaceAll(': ', '：')}: ${SECOND}`);
      expect(await status(100, SECOND)).toBe('conflict');
      for (const id of [PARENT, 101]) {
        expect(await texts(id)).not.toContain(SECOND);
        expect(await status(id, SECOND)).toBe('pass');
      }
    },
  );

  it.each([
    ['C: 分割後の回答', true, false],
    ['D: 分割前の回答', false, false],
    ['C: 分割後の改訂指示', true, true],
    ['D: 分割前の改訂指示', false, true],
  ])('%s', async (_name, splitFirst, revision) => {
    ask();
    if (splitFirst) await split();
    await writeAnswered();
    if (revision) add(PARENT, 'plan_revision_requested', { instruction: UI_ANSWER });
    else answer(UI_ANSWER, '- 否定行の片付け方\n- 統合元の扱い');
    if (!splitFirst) await split();
    const where = {
      taskId: PARENT,
      cause: revision ? 'plan_revision_requested' : 'question_resolved',
    };
    const original = JSON.stringify(await prisma.workflowTransition.findMany({ where }));
    for (const excluded of [SECOND, NOBODY, '空行の後の続き', '否定行の片付け方']) {
      expect(await texts(PARENT)).not.toContain(excluded);
    }
    expect(await status(PARENT, SECOND)).toBe('pass');
    expect(await status(PARENT, FIRST)).toBe('conflict');
    expect(JSON.stringify(await prisma.workflowTransition.findMany({ where }))).toBe(original);
  });

  it('E: a line written back after the split is not collected', async () => {
    await split();
    await adoptTaskFitRecommendations(PARENT, extractTaskFit(RESEARCH)!);
    expect(await texts(PARENT)).toContain(FIRST);
    expect(await texts(PARENT)).not.toContain(SECOND);
    expect(await status(PARENT, SECOND)).toBe('pass');
  });

  it.each([
    ['heading form', UI_ANSWER, '今の完了条件のまま進める'],
    ['plain form', PLAIN_ANSWER, 'ほかは推奨どおりに進めてください'],
  ])('F: only the excluded blocks are cut from the %s', async (_name, body, rest) => {
    ask();
    await split();
    answer(body);
    add(PARENT, 'plan_revision_requested', { instruction: body });
    const collected = await texts(PARENT);
    expect(collected).toContain(FIRST);
    expect(collected).toContain(rest);
    expect(collected).not.toContain(SECOND);
    expect(collected).not.toContain(NOBODY);
  });

  it('G: what a person wrote is checked for every part', async () => {
    await split();
    for (const id of [PARENT, 100, 101]) {
      expect(await texts(id)).toContain(HUMAN);
      expect(await texts(id)).toContain(SUPPLEMENT);
      expect(await status(id, HUMAN)).toBe('conflict');
    }
  });

  it('H: the same id asked again about another summary keeps its text', async () => {
    ask();
    await split();
    ask([{ ...parsed()[1], summary: '通知の出し方' }]);
    answer('design:d2: A。通知は朝にまとめて出す');
    expect(await texts(PARENT)).toContain('通知は朝にまとめて出す');
  });

  it('I: an older size-only split gives no part an investigation decision', async () => {
    ask();
    const half = (id: string) => ({ title: id, scope: `${id}の範囲`, acceptanceCriteria: [id] });
    await applyTaskFitSelections(
      PARENT,
      { split: [half('前半'), half('後半')], openDecisions: parsed() },
      [{ questionId: 'split', selectedKey: 'split' }, ...selections],
    );
    answer(UI_ANSWER);
    for (const id of [PARENT, 100]) {
      for (const excluded of [FIRST, SECOND, NOBODY]) {
        expect(await texts(id)).not.toContain(excluded);
      }
    }
  });

  it('keeps the exclusion when the split record is lost', async () => {
    dropSplitRecord = true;
    await adoptTaskFitRecommendations(PARENT, extractTaskFit(RESEARCH)!);
    await split();
    expect(await status(PARENT, SECOND)).toBe('pass');
  });

  it('files nothing when the report cannot be read', async () => {
    const read = prisma.workflowFile.findFirst;
    prisma.workflowFile.findFirst = async () => {
      throw new Error('research read failed');
    };
    try {
      expect(await split()).toMatchObject({ ok: false, followUpTaskIds: [] });
      expect(tasks.size).toBe(1);
    } finally {
      prisma.workflowFile.findFirst = read;
    }
  });

  // The split is rolled back then, so the task is whole again and every
  // decision is its own until the retry writes the record.
  it('checks every decision again when the description write fails, until a retry', async () => {
    await adoptTaskFitRecommendations(PARENT, extractTaskFit(RESEARCH)!);
    const update = prisma.task.update;
    prisma.task.update = async (a: { where: { id: number }; data: Row }) => {
      if (a.where.id === PARENT && 'description' in a.data) throw new Error('write failed');
      return update(a);
    };
    try {
      expect(await split()).toMatchObject({ ok: false });
      expect(await status(PARENT, SECOND)).toBe('conflict');
    } finally {
      prisma.task.update = update;
    }
    expect(await split()).toMatchObject({ ok: true });
    expect(await status(PARENT, SECOND)).toBe('pass');
  });

  it('changes nothing for a task that was never split', async () => {
    ask();
    answer(UI_ANSWER);
    expect(await texts(PARENT)).toContain(SECOND);
    expect(await texts(PARENT)).toContain(NOBODY);
  });

  it('決定の読取失敗を判断なしとして扱わない', async () => {
    const read = prisma.workflowTransition.findMany;
    prisma.workflowTransition.findMany = async () => {
      throw new Error('決定の読取失敗');
    };
    try {
      await expect(collectOperatorDecisions(PARENT)).rejects.toThrow('決定の読取失敗');
    } finally {
      prisma.workflowTransition.findMany = read;
    }
  });

  it('leaves answers without a question, and empty ones, as they are', async () => {
    await split();
    answer(`design:d2: A。${SECOND}`);
    answer('');
    expect(await texts(PARENT)).toContain(SECOND);
  });
});
