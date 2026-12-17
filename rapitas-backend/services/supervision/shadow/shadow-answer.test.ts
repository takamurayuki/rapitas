/**
 * shadow-answer.test
 *
 * Shadow answers on a real SQLite database: both variants are stored without
 * touching the task, answers are judged through the real answer records, an
 * answered pause never gets a draft, and a racing answer or a second pass adds
 * nothing.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AB as GATED,
  answered,
  at,
  closeDb,
  current,
  db,
  pause,
  PROXY,
  qmd,
  resetDb,
  task,
  tr,
  version,
} from '../answer-records/answer-record.fixture';
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../utils/ai-client', () => ({ sendAIMessage: async () => ({ content: '' }) }));
const gather = mock(async (_target: Record<string, unknown>) => ({
  status: 'ok',
  units: [],
  needsHuman: false,
  withheld: [],
  missing: [],
  failedSources: [],
  recorded: true,
  text: 'K-1 過去の記録',
  belowFloor: 0,
  droppedByLimit: 0,
  droppedByChars: 0,
}));
mock.module('../../assistant/evidence/gather-decision-evidence', () => ({
  gatherDecisionEvidence: gather,
  KNOWLEDGE_RECALL_LIMIT: 15,
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
  WITHHELD_PREFIX: '食い違いの相手を読めないため使わなかった知識: ',
}));

const { generateShadowAnswer } = await import('./shadow-answer');
const { runShadowPass, syncShadowAnswers, startShadowAnswerScheduler, stopShadowAnswerScheduler } =
  await import('./shadow-scheduler');
const { loadAnswerDelegationSummary, formatAnswerDelegationSection } =
  await import('../../reporting/answer-delegation-section');
const shadowDb = db as unknown as Parameters<typeof runShadowPass>[0];

/** A two-choice question with nothing that needs a person. */
const PLAIN = qmd([
  {
    id: 'Q1',
    options: [
      { key: 'A', label: '続ける' },
      { key: 'B', label: '止める' },
    ],
    recommended: 'A',
  },
]);
const prompts: string[] = [];
/** With knowledge ラピ picks A, without it B. */
const chooser = mock(async ({ prompt }: { systemPrompt: string; prompt: string }) => {
  prompts.push(prompt);
  const key = prompt.includes('K-1') ? 'A' : 'B';
  const sel = { questionId: 'Q1', selectedKey: key, reason: 'r' };
  const src = { kind: 'question', quote: '本文' };
  return JSON.stringify({ selections: [key === 'B' ? { ...sel, source: src } : sel] });
});
const lessonsReader = async () => ({ status: 'ok' as const, text: '教訓', headings: [] });
const deps = (s: number) => ({ chooser, lessonsReader, now: at(s) });
const pass = (s: number) => runShadowPass(shadowDb, deps(s));

const shadows = async () =>
  (
    await db.assistantAction.findMany({
      where: { capabilityId: 'supervision.shadow-answer' },
      orderBy: { id: 'asc' },
    })
  ).map((r) => ({ ...JSON.parse(r.resultJson!), status: r.status, createdAt: r.createdAt }));
const snapshot = async () => ({
  tasks: await db.task.findMany({ orderBy: { id: 'asc' } }),
  files: await db.workflowFile.findMany({ orderBy: { id: 'asc' } }),
  versions: await db.workflowFileVersion.findMany({ orderBy: { id: 'asc' } }),
  transitions: await db.workflowTransition.findMany({ orderBy: { id: 'asc' } }),
});

/** A task waiting on `md`, paused at second `s`. */
async function waiting(md = PLAIN, s = 10) {
  const id = await task('awaiting_question');
  await current(id, md);
  const pauseId = await pause(id, s);
  return { id, pauseId };
}
/** The operator answers: archive, append, transition, resume. */
async function answer(taskId: number, md: string, s: number, selectedKey = 'A') {
  await version(taskId, s, md);
  await db.workflowFile.updateMany({
    where: { taskId, fileType: 'question' },
    data: { content: answered(md, `${selectedKey}。理由: x`) },
  });
  const id = await tr(taskId, s, 'question_resolved', {
    meta: { sourceLabel: PROXY, selections: [{ questionId: 'Q1', selectedKey }] },
  });
  await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
  return id;
}

beforeEach(async () => {
  await resetDb();
  prompts.length = 0;
  chooser.mockClear();
  gather.mockClear();
});
afterAll(async () => {
  stopShadowAnswerScheduler();
  await closeDb();
});

describe('generating a shadow answer', () => {
  test('both variants are stored in one row and nothing of the task changes', async () => {
    const long = `## 指摘\n${'あ'.repeat(4000)}指摘の末尾\n## 書き直しの案\n案の末尾\n\n${PLAIN}`;
    await waiting(long);
    const before = await snapshot();
    expect((await pass(20)).generated).toBe(1);
    expect(await snapshot()).toEqual(before);
    const [row, ...rest] = await shadows();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      state: 'pending',
      status: 'proposed',
      category: 'design_choice',
      questionIds: ['Q1'],
      freeText: false,
      bodyTruncated: false,
      verdicts: null,
    });
    expect(row.createdAt.getTime()).toBe(at(10).getTime());
    expect(row.variants.withKnowledge.selections[0].selectedKey).toBe('A');
    expect(row.variants.withoutKnowledge.selections[0].selectedKey).toBe('B');
    for (const p of prompts) {
      expect(p).toContain('指摘の末尾');
      expect(p).toContain('案の末尾');
    }
    // Only the knowledge variant searches, cut off at the pause.
    expect(gather).toHaveBeenCalledTimes(1);
    expect(gather.mock.calls[0][0].asOf).toEqual(at(10));
  });

  test('a body over the shadow limit is marked as cut', async () => {
    await waiting(`${'あ'.repeat(20001)}\n\n${PLAIN}`);
    await pass(20);
    expect((await shadows())[0].bodyTruncated).toBe(true);
  });

  test('a free-text question gets two drafts, only one with knowledge', async () => {
    await waiting('# 質問\n何を良くしたいですか');
    await pass(20);
    const [row] = await shadows();
    expect(row).toMatchObject({ freeText: true, questionIds: [] });
    expect(row.variants.withKnowledge.outcome).toBe('answered');
    expect(row.variants.withoutKnowledge.text.length).toBeGreaterThan(0);
    expect(chooser).toHaveBeenCalledTimes(2);
    expect(gather).toHaveBeenCalledTimes(1);
    expect(gather.mock.calls[0][0].asOf).toEqual(at(10));
  });

  test('a block mixing choices and free text keeps the choices in the draft input', async () => {
    const mixed = qmd([
      { id: 'Q1', options: [{ key: 'A', label: '選択肢の文言' }] },
      { id: 'Q2', options: [] },
    ]).replace('"id":"Q2"', '"id":"Q2","freeTextRequired":true');
    await waiting(mixed);
    await pass(20);
    expect((await shadows())[0]).toMatchObject({ freeText: true, questionIds: ['Q1', 'Q2'] });
    expect(prompts[0]).toContain('A: 選択肢の文言');
  });

  test.each([
    [
      'the lessons are unreadable',
      { lessonsReader: async () => ({ status: 'unavailable' as const, reason: 'x' }) },
      'lessons_unavailable',
    ],
    [
      'the model is down',
      {
        chooser: async () => {
          throw new Error('down');
        },
      },
      'model_unavailable',
    ],
    ['the draft is blank', { chooser: async () => '  ' }, 'invalid_choice'],
  ])('free text escalates when %s', async (_n, over, reason) => {
    const { id, pauseId } = await waiting('# 質問\n何を良くしたいですか');
    await generateShadowAnswer(shadowDb, id, pauseId, { ...deps(20), ...over });
    expect((await shadows())[0].variants.withKnowledge).toMatchObject({
      outcome: 'escalate',
      reason,
    });
  });

  test('at most three pauses are drafted per pass', async () => {
    for (let i = 0; i < 4; i++) await waiting();
    expect((await pass(20)).generated).toBe(3);
    expect((await pass(30)).generated).toBe(1);
    expect((await pass(40)).generated).toBe(0);
    expect(await shadows()).toHaveLength(4);
  });

  test('two passes started together run once', async () => {
    await waiting();
    await Promise.all([
      syncShadowAnswers(shadowDb, deps(20)),
      syncShadowAnswers(shadowDb, deps(20)),
    ]);
    expect(chooser).toHaveBeenCalledTimes(2);
    expect(await shadows()).toHaveLength(1);
  });
});

describe('never reading an answer', () => {
  test.each([
    ['an answer heading with no transition yet', answered(PLAIN, 'A')],
    ['an intake answer heading', `${PLAIN}\n\n## 回答（${PROXY}）\nA`],
  ])('%s: no draft', async (_n, md) => {
    await waiting(md);
    await pass(20);
    expect(chooser).not.toHaveBeenCalled();
    expect(await shadows()).toEqual([]);
  });

  test('an answer transition after the pause: no draft even while still waiting', async () => {
    const { id, pauseId } = await waiting();
    await tr(id, 15, 'question_resolved', { actor: 'system' });
    expect(await generateShadowAnswer(shadowDb, id, pauseId, deps(20))).toBe('ineligible');
    expect(chooser).not.toHaveBeenCalled();
  });

  test('an older pause is not drafted from the newer question', async () => {
    const { id, pauseId } = await waiting();
    await pause(id, 15);
    expect(await generateShadowAnswer(shadowDb, id, pauseId, deps(20))).toBe('ineligible');
  });

  test.each([
    ['the operator answers', (id: number) => answer(id, PLAIN, 15)],
    [
      'the question is replaced',
      (id: number) =>
        db.workflowFile.updateMany({ where: { taskId: id }, data: { content: `${PLAIN}\n次` } }),
    ],
  ])('%s during the model call: the draft is thrown away', async (_n, race) => {
    const { id, pauseId } = await waiting();
    const result = await generateShadowAnswer(shadowDb, id, pauseId, {
      ...deps(20),
      chooser: async (input) => {
        await race(id);
        return chooser(input);
      },
    });
    expect(result).toBe('discarded');
    expect(await shadows()).toEqual([]);
  });

  test('a pause answered before the first pass is counted as missed, then backfilled once', async () => {
    const { id } = await waiting();
    await answer(id, PLAIN, 15);
    expect((await pass(16)).missed).toBe(0);
    expect(await pass(1000)).toMatchObject({ missed: 1, backfilled: 1, generated: 0 });
    expect(await pass(2000)).toMatchObject({ missed: 0, backfilled: 0 });
    expect(chooser).toHaveBeenCalledTimes(2);
    expect(await shadows()).toEqual([
      expect.objectContaining({ state: 'judged', status: 'executed', backfilled: true }),
    ]);
  });

  test('a pause older than 24 hours is not counted', async () => {
    const { id } = await waiting();
    await answer(id, PLAIN, 15);
    expect((await pass(15 + 86_400)).missed).toBe(0);
  });
});

describe('failures and repeats', () => {
  test('a second save between the first one read and write adds no row', async () => {
    const { id, pauseId } = await waiting();
    let second: Promise<unknown> | null = null;
    await generateShadowAnswer(shadowDb, id, pauseId, {
      ...deps(20),
      afterRead: async () => {
        if (second) return;
        second = generateShadowAnswer(shadowDb, id, pauseId, deps(20));
        await new Promise((r) => setTimeout(r, 300));
      },
    });
    await second;
    expect(await shadows()).toHaveLength(1);
  });

  test('stopped before the save: no row is left and the next pass drafts it', async () => {
    const { id, pauseId } = await waiting();
    await expect(
      generateShadowAnswer(shadowDb, id, pauseId, {
        ...deps(20),
        beforeSave: async () => {
          throw new Error('restart');
        },
      }),
    ).rejects.toThrow('restart');
    expect(await shadows()).toEqual([]);
    expect((await pass(30)).generated).toBe(1);
  });

  test('one task failing to save does not stop the other', async () => {
    const bad = await waiting();
    await waiting();
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_one BEFORE INSERT ON "AssistantAction" WHEN NEW."taskId" = ${bad.id} BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    try {
      expect((await pass(20)).generated).toBe(1);
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_one');
    }
  });
});

describe('judging after the operator answers', () => {
  test('match and mismatch are fixed once, through the real answer record', async () => {
    const { id, pauseId } = await waiting();
    await pass(20);
    await answer(id, PLAIN, 100, 'A');
    expect((await pass(110)).judged).toBe(0);
    expect((await shadows())[0].state).toBe('pending');
    expect((await pass(1000)).judged).toBe(1);
    const [row] = await shadows();
    expect(row).toMatchObject({
      key: `pause:${pauseId}`,
      state: 'judged',
      status: 'executed',
      answeredAt: at(100).toISOString(),
      verdicts: {
        withKnowledge: { verdict: 'match' },
        withoutKnowledge: { verdict: 'mismatch' },
      },
    });
    expect(
      await db.assistantAction.count({ where: { capabilityId: 'supervision.answer-record' } }),
    ).toBe(1);
    await tr(id, 1100, 'verify_repair', { actor: 'system' });
    await pass(2000);
    expect(await shadows()).toEqual([row]);

    // The report reads the stored verdicts back.
    const summary = await loadAnswerDelegationSummary(at(3000));
    const section = formatAnswerDelegationSection(summary);
    expect(section).toContain('| あり | 100.0%（1/1） |');
    expect(section).toContain('| なし | 0.0%（0/1） |');
  });

  test('判定した行の deviations に問いごとの種類が保存される', async () => {
    const { id } = await waiting();
    await pass(20);
    await answer(id, PLAIN, 100, 'A');
    await pass(1000);
    const [row] = await shadows();
    const q = { questionId: 'Q1', actual: 'A', recommended: 'A' };
    expect(row.deviations).toEqual({
      withKnowledge: [{ ...q, rapi: 'A', kind: 'match' }],
      withoutKnowledge: [{ ...q, rapi: 'B', kind: 'rapi_deviated' }],
    });
  });

  test('a question that needs a person is judged but kept out of the rates', async () => {
    const { id } = await waiting(GATED);
    await pass(20);
    await answer(id, GATED, 100);
    await pass(1000);
    expect((await shadows())[0]).toMatchObject({ state: 'judged', needsHuman: true });
    const summary = await loadAnswerDelegationSummary(at(3000));
    expect(summary?.knowledge.withKnowledge.total).toBe(0);
    expect(summary?.counts.needsHuman).toBe(1);
  });

  test('a miss reads the outcome of the operator answer when the report is made', async () => {
    const { id } = await waiting();
    await pass(20);
    await answer(id, PLAIN, 100, 'B');
    await pass(1000);
    await tr(id, 1100, 'verify_repair', { actor: 'system' });
    const summary = await loadAnswerDelegationSummary(at(3000));
    expect(summary?.categories.find((c) => c.category === 'design_choice')).toMatchObject({
      matches: 0,
      total: 1,
    });
  });

  test('a free-text pause is judged indeterminate', async () => {
    const md = '# 質問\n何を良くしたいですか';
    const { id } = await waiting(md);
    await pass(20);
    await answer(id, md, 100);
    await pass(1000);
    expect((await shadows())[0].verdicts.withKnowledge).toEqual({
      verdict: 'indeterminate',
      reason: 'free_text',
    });
  });

  test('the answer record cannot be saved: stays pending, judged on a later pass', async () => {
    const { id } = await waiting();
    await pass(20);
    await answer(id, PLAIN, 100);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_rec BEFORE INSERT ON "AssistantAction" WHEN NEW."capabilityId" = 'supervision.answer-record' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    try {
      expect((await pass(1000)).judged).toBe(0);
      expect((await shadows())[0].state).toBe('pending');
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_rec');
    }
    expect((await pass(2000)).judged).toBe(1);
  });

  test.each([
    ['task_missing', async (id: number) => void (await db.task.deleteMany({ where: { id } }))],
    [
      'auto_answered',
      async (id: number) => void (await tr(id, 100, 'question_resolved', { actor: 'system' })),
    ],
    [
      'superseded',
      async (id: number) => void (await pause(id, 100, 'file_saved:question', { x: 1 })),
    ],
  ])('a pause that will never be answered is closed: %s', async (reason, happen) => {
    const { id } = await waiting(qmd([{ id: 'Q1', options: [{ key: 'A', label: 'a' }] }]));
    await pass(20);
    await db.task.updateMany({ where: { id }, data: { workflowStatus: 'in_progress' } });
    await happen(id);
    await pass(1000);
    expect((await shadows())[0]).toMatchObject({
      state: 'closed',
      closedReason: reason,
      status: 'executed',
    });
  });
});

describe('the scheduler', () => {
  test('runs at once, never twice for two starts, and stop() ends it', async () => {
    let runs = 0;
    const run = async () => void (runs += 1);
    startShadowAnswerScheduler(40, run);
    startShadowAnswerScheduler(40, run);
    await new Promise((r) => setTimeout(r, 10));
    expect(runs).toBe(1);
    await new Promise((r) => setTimeout(r, 120));
    stopShadowAnswerScheduler();
    const seen = runs;
    expect(seen).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 90));
    expect(runs).toBe(seen);
  });

  test('the production startup registers it', () => {
    const src = readFileSync(join(import.meta.dir, '../../system/startup-warmup.ts'), 'utf8');
    expect(src).toContain("['shadow-answer-scheduler', () => startShadowAnswerScheduler()]");
  });

  test('the shadow modules never reach the code that applies an answer', () => {
    for (const file of [
      'shadow-answer.ts',
      'shadow-backfill.ts',
      'shadow-draft.ts',
      'shadow-pre-answer.ts',
      'shadow-records.ts',
      'shadow-scheduler.ts',
    ]) {
      const src = readFileSync(join(import.meta.dir, file), 'utf8');
      expect(src).not.toMatch(/from '[^']*(routes\/|question-answer-apply|workflow-reconciler)/);
      expect(src).not.toContain('applyQuestionAnswerByKind(');
    }
  });
});
