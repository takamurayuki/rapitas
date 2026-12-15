/**
 * split-rewrite-answer.test
 *
 * A criteria rewrite and a split in one answer (#1891, seen on task 1864),
 * through the production entries only: settleCriteriaFromResearch,
 * buildRoleTexts, and the answer dispatch (applyQuestionAnswerByKind) a person
 * and the question timeout both use. The criteria write updates the row as the
 * real one does, so the split reads what the answer settled, and the review
 * record is the one the entry itself wrote.
 *
 * NOTE: Imports nothing the change adds, so the same file runs against the code
 * before it and fails on the verdict.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { scopeTestCriteria } from '../../../../intake/criteria-autofix';
import {
  addTransition,
  metaOf as allMetaOf,
  resetState,
  state,
  TASK_ID,
} from '../../file-split/__tests__/file-split-fixture';

type Row = Record<string, unknown>;
let failRewriteRead = false;

const ROOT = '../../../../..';
const file = async (_db: unknown, input: Row) => {
  const task = { id: 200 + state.created.length, ...input };
  state.created.push(task);
  return task;
};
mock.module(`${ROOT}/services/task/task-mutations`, () => ({
  createTask: file,
  finishSplitTaskCreation: async () => undefined,
}));
mock.module(`${ROOT}/services/task/task-create-helpers`, () => ({
  insertParentTask: (_tx: unknown, input: Row) => file(null, input),
}));
mock.module(`${ROOT}/services/task/task-dependencies`, () => ({
  setPrerequisites: async () => ({ ok: true }),
  setPrerequisitesInTransaction: async () => ({ ok: true }),
}));
mock.module(`${ROOT}/services/task/task-criteria-write`, () => ({
  JURY_RESULT_DISCARDED_HALT_REASON: 'jury_result_discarded',
  criteriaFreezeReason: () => null,
  writeTaskCriteria: async (
    _db: unknown,
    input: { taskId: number; next: { acceptanceCriteria: string[] } },
  ) => {
    const saved = JSON.stringify(scopeTestCriteria(input.next.acceptanceCriteria));
    const target =
      input.taskId === TASK_ID ? state.task : state.created.find((t) => t.id === input.taskId);
    target!.acceptanceCriteria = saved;
    return { ok: true };
  },
}));
mock.module('../../../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
  publicationAborted: async () => false,
  PUBLICATION_CANCELLED_ERROR: '',
}));
mock.module(`${ROOT}/routes/workflow/handlers/workflow-handlers-resume-redispatch`, () => ({
  triggerRedispatchAfterResume: async () => undefined,
  triggerReExecutionAfterAnswer: async () => undefined,
}));

// The fixture has what a person's answer needs; the timeout answer needs more.
const db = (await import(`${ROOT}/config`)).prisma as unknown as Record<string, Row>;
const findTransition = db.workflowTransition!.findFirst as (a: {
  where: { cause?: unknown };
}) => Promise<unknown>;
db.workflowTransition!.findFirst = async (a: { where: { cause?: unknown } }) => {
  if (failRewriteRead && a.where.cause === 'criteria_reviewed') throw new Error('db down');
  return findTransition(a);
};
db.task!.findUniqueOrThrow = async () => ({ ...state.task });
db.themeAutoRun = { findFirst: async () => null };
db.workflowFileVersion = { create: async () => ({}) };
const askedAt = new Date(2);
db.workflowFile = {
  findFirst: async (a: { where: { content?: string } }) =>
    a.where.content === undefined
      ? null
      : { taskId: TASK_ID, fileType: 'question', content: a.where.content },
  updateMany: async () => ({ count: 1 }),
};

const { settleCriteriaFromResearch } = await import('../../../research-criteria-review');
const { applyQuestionAnswerByKind } = await import(
  `${ROOT}/routes/workflow/handlers/workflow-handlers-resume-dispatch`
);
const { buildRoleTexts } = await import('../../../workflow-role-prompts');

const purpose = (id: string, acceptanceCriteria: string[]) => ({
  id,
  title: `${id}の目的`,
  scope: `${id}の範囲`,
  files: [`rapitas-backend/services/${id}/x.ts`],
  acceptanceCriteria,
  dependsOn: [],
});
const block = (label: string, value: object) =>
  ['', '```json ' + label, JSON.stringify(value), '```', ''].join('\n');

interface Scenario {
  original: string[];
  proposed?: string[];
  replaces?: number[][];
  /** The criteria of each purpose; one entry means nothing to split. */
  parts: string[][];
  openDecisions?: object[];
  over?: Row;
}

async function research(s: Scenario): Promise<boolean> {
  resetState();
  Object.assign(state.task, {
    title: '分ける',
    description: '元の説明',
    workflowStatus: 'research_done',
    acceptanceCriteria: JSON.stringify(s.original),
    autoRunExcluded: false,
    ...s.over,
  });
  const review = s.proposed
    ? {
        verdict: 'revise',
        findings: [{ index: 0, kind: 'ambiguous', problem: '二通りに読める' }],
        proposed: s.proposed,
        ...(s.replaces ? { replaces: s.replaces } : {}),
      }
    : { verdict: 'ok', findings: [], proposed: [] };
  const purposes = s.parts.map((criteria, i) => purpose(['a', 'b'][i]!, criteria));
  const fit = {
    plannedFiles: purposes.flatMap((p) => p.files),
    kinds: ['workflow'],
    split: [],
    openDecisions: s.openDecisions ?? [],
    purposes,
  };
  state.files.research = '# 調査\n' + block('criteria-review', review) + block('task-fit', fit);
  return settleCriteriaFromResearch(TASK_ID, state.files.research);
}

const metaOf = (cause: string): Row => allMetaOf(cause).at(-1)!;
const answer = (selections: [string, string][]) =>
  applyQuestionAnswerByKind({
    taskId: TASK_ID,
    actor: 'user',
    selections: selections.map(([questionId, selectedKey]) => ({ questionId, selectedKey })),
  });

// The question timeout adopting a pending "split by file count" recommendation.
// NOTE: The pause is seeded by hand — file-split-question.ts recommends only keep
// or revise today, while the timeout path also accepts a stored split.
async function timeoutSplit(parts: object[]) {
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'file_split',
        summary: '分け方',
        options: ['split', 'keep'].map((key) => ({ key, label: key, planImpact: 'none' })),
        recommended: 'split',
        recommendedReason: '推奨',
      },
    ],
  };
  state.files.question = block('json:options', options).replace('```json json:', '```json:');
  state.task.workflowStatus = 'awaiting_question';
  addTransition({
    cause: 'task_fit_file_split_question',
    fromStatus: 'research_done',
    toStatus: 'awaiting_question',
    metadata: JSON.stringify({
      previousStatus: 'research_done',
      kind: 'execution_continuation',
      fileSplit: { stage: 'research', parts },
    }),
  });
  return applyQuestionAnswerByKind({
    taskId: TASK_ID,
    actor: 'system',
    answer: 'split',
    selections: [{ questionId: 'file_split', selectedKey: 'split' }],
    expectedQuestion: {
      pauseTransitionId: state.transitions.at(-1)!.id,
      content: state.files.question,
    },
    timeoutDedicatedAnswer: { updatedAt: askedAt, timeoutMs: 900_000, note: '' },
  });
}

// The test-scope and 300-line criteria every split task gets are not compared.
const own = (list: string[]) =>
  list.filter((c) => !c.includes('300行') && !c.includes('直接 import しているテスト'));
const kept = () => own(JSON.parse(String(state.task.acceptanceCriteria)) as string[]);
const followUp = () => own(state.created[0]!.acceptanceCriteria as string[]);

const ORIG = ['A を直す', 'B を直す'];
const NEW = ['A のテストで確かめる', 'B のテストで確かめる'];
const TWO: Scenario = {
  original: ORIG,
  proposed: NEW,
  replaces: [[0], [1]],
  parts: [[ORIG[0]!], [ORIG[1]!]],
};

beforeEach(() => {
  resetState();
  failRewriteRead = false;
});

describe('the boundary table', () => {
  it('adopt with a split writes only the rewritten wording to each part', async () => {
    expect(await research(TWO)).toBe(true);
    await answer([['criteria', 'adopt']]);
    expect(kept()).toEqual([NEW[0]]);
    expect(followUp()).toEqual([NEW[1]]);
  });

  it('keep with a split writes only the original wording to each part', async () => {
    for (const parts of [TWO.parts, [[NEW[0]!], [NEW[1]!]]]) {
      await research({ ...TWO, parts });
      await answer([['criteria', 'keep']]);
      expect(kept()).toEqual([ORIG[0]]);
      expect(followUp()).toEqual([ORIG[1]]);
    }
  });

  it('adopt without a split writes the proposal and files nothing', async () => {
    await research({ ...TWO, parts: [ORIG] });
    await answer([['criteria', 'adopt']]);
    expect(kept()).toEqual(NEW);
    expect(state.created).toHaveLength(0);
  });

  it('a proposed criterion no part claims stays in part 1 and is recorded', async () => {
    const added = '新しく足した条件';
    await research({ ...TWO, proposed: [...NEW, added], replaces: [[0], [1], []] });
    await answer([['criteria', 'adopt']]);
    expect(kept()).toEqual([NEW[0], added]);
    expect(followUp()).toEqual([NEW[1]]);
    expect(metaOf('task_fit_split_applied').unassignedCriteria).toEqual([added]);
  });
});

describe('wordings that share a sentence', () => {
  const proposed = [ORIG[1]!, 'C を直す'];
  const shared = { ...TWO, proposed };

  it('adopt does not pull the other part sentence in', async () => {
    await research(shared);
    await answer([['criteria', 'adopt']]);
    expect(kept()).toEqual([proposed[0]]);
    expect(followUp()).toEqual([proposed[1]]);
  });

  it('keep with parts copied from the proposal goes back to the originals', async () => {
    await research({ ...shared, parts: [[proposed[0]!], [proposed[1]!]] });
    await answer([['criteria', 'keep']]);
    expect(kept()).toEqual([ORIG[0]]);
    expect(followUp()).toEqual([ORIG[1]]);
  });
});

describe('a proposal that only reorders the criteria', () => {
  // Whitespace differs too: each part keeps its own sentence as it was.
  const proposed = [ORIG[1]!.replace(' ', ''), ORIG[0]!.replace(' ', '')];

  it.each(['adopt', 'keep'])('%s leaves each part its own sentence', async (choice) => {
    await research({ ...TWO, proposed });
    await answer([['criteria', choice]]);
    expect(kept()).toEqual([ORIG[0]]);
    expect(followUp()).toEqual([ORIG[1]]);
  });
});

describe('parts that copied only a sentence both wordings have', () => {
  const original = [ORIG[0]!, 'B を 直す'];
  const proposed = ['Bを直す', 'C を直す'];

  it('the original spelling shows which wording was copied', async () => {
    await research({ ...TWO, original, proposed, parts: [[original[1]!], [original[1]!]] });
    await answer([['criteria', 'adopt']]);
    expect(followUp()).toEqual([proposed[1]]);
    expect(kept()).toEqual([proposed[1], proposed[0]]);
  });
});

describe('task 1864', () => {
  it('task 1864 shape leaves no pre-rewrite sentence', async () => {
    const original = ['表の5行を固定する', '入口を直す', '記録を残す', '画面を直す', '行数を守る'];
    const proposed = [
      '表の5行を固定する（5行目は unverifiable）',
      '入口を直し、テストで確かめる',
      '記録を残し、テストで確かめる',
      '画面を直し、撮って確かめる',
      '行数を wc で確かめる',
    ];
    await research({
      original,
      proposed,
      replaces: [[0], [1], [2], [3], [4]],
      parts: [
        [original[0]!, original[1]!, original[4]!],
        [original[2]!, original[3]!, original[4]!],
      ],
      openDecisions: [
        {
          id: 'd1',
          summary: '設計の選択',
          options: [
            { key: 'A', label: '甲' },
            { key: 'B', label: '乙' },
          ],
          recommended: 'A',
        },
      ],
    });
    await answer([
      ['criteria', 'adopt'],
      ['design:d1', 'B'],
    ]);
    expect(kept().sort()).toEqual([proposed[0]!, proposed[1]!, proposed[4]!].sort());
    expect(followUp()).toEqual([proposed[2]!, proposed[3]!, proposed[4]!]);
    const all = [...kept(), ...followUp()];
    for (const sentence of original) expect(all).not.toContain(sentence);
  });
});

describe('the other entries', () => {
  it('a system-filed task splits with the rewritten wording', async () => {
    expect(await research({ ...TWO, over: { agentGenerated: true } })).toBe(false);
    expect(kept()).toEqual([NEW[0]]);
    expect(followUp()).toEqual([NEW[1]]);
  });

  it('writeSplitInTransaction aligns the parts too', async () => {
    // One purpose: adopting rewrites the criteria and files nothing yet.
    await research({ ...TWO, parts: [ORIG] });
    await answer([['criteria', 'adopt']]);
    const part = (id: string, criterion: string, dependsOn: number[]) => ({
      ...purpose(id, [criterion]),
      purposeIds: [id],
      dependsOn,
    });
    const answered = await timeoutSplit([part('a', ORIG[0]!, []), part('b', ORIG[1]!, [0])]);
    expect(answered.toStatus).toBe('research_done');
    expect(kept()).toEqual([NEW[0]]);
    expect(followUp()).toEqual([NEW[1]]);
  });

  it('a failed rewrite read files nothing', async () => {
    await research(TWO);
    failRewriteRead = true;
    await answer([['criteria', 'adopt']]);
    expect(state.created).toHaveLength(0);
    expect(metaOf('task_fit_split_failed')).toMatchObject({ error: 'db down' });
  });

  it('the researcher prompt asks for replaces in both languages', () => {
    for (const language of ['ja', 'en'] as const) {
      const text = buildRoleTexts(1, { title: 't', description: null }, language);
      expect(text.researcher.output).toContain('"replaces":');
    }
  });
});
