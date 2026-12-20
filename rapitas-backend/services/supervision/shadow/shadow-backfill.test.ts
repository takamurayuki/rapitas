/**
 * shadow-backfill.test
 *
 * Passes over a real SQLite database: a pause the operator answered before it
 * was drafted is drafted afterwards from the pre-answer question only, judged,
 * or left missed with the reason; the per-pass draft limit holds.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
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
let knowledgeDown = false;
const gather = mock(async (_target: Record<string, unknown>) => ({
  status: knowledgeDown ? 'unavailable' : 'ok',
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

const { runShadowPass } = await import('./shadow-scheduler');
const shadowDb = db as unknown as Parameters<typeof runShadowPass>[0];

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
/** Markers that exist only in texts written by or after the operator's answer. */
const LEAKS = ['漏れ印-回答', '漏れ印-回答後の質問', '漏れ印-計画', '漏れ印-説明'];

const prompts: string[] = [];
const chooser = mock(async ({ prompt }: { systemPrompt: string; prompt: string }) => {
  prompts.push(prompt);
  const key = prompt.includes('K-1') ? 'A' : 'B';
  // A departure from the recommendation (A) carries a source, as task 1934 requires.
  const source = key === 'B' ? { kind: 'question', quote: '本文' } : undefined;
  return JSON.stringify({
    selections: [{ questionId: 'Q1', selectedKey: key, reason: 'r', source }],
  });
});
const okLessons = async () => ({ status: 'ok' as const, text: '教訓', headings: [] });
type Deps = NonNullable<Parameters<typeof runShadowPass>[1]>;
const pass = (s: number, over: Deps = {}) =>
  runShadowPass(shadowDb, { chooser, lessonsReader: okLessons, now: at(s), ...over });

const shadows = async () =>
  (
    await db.assistantAction.findMany({
      where: { capabilityId: 'supervision.shadow-answer' },
      orderBy: { taskId: 'asc' },
    })
  ).map((r) => ({ ...JSON.parse(r.resultJson!), status: r.status, raw: r.resultJson! }));

async function waiting(md = PLAIN, s = 10) {
  const id = await task('awaiting_question');
  await current(id, md);
  const pauseId = await pause(id, s);
  return { id, pauseId };
}
const resume = (id: number) =>
  db.task.update({ where: { id }, data: { workflowStatus: 'in_progress' } });
const selections = [{ questionId: 'Q1', selectedKey: 'A' }];

/** Continuation answer: archive, append, transition; then later question and plan. */
async function answerContinuation(id: number, md = PLAIN, s = 15) {
  await version(id, s, md);
  await db.workflowFile.updateMany({
    where: { taskId: id, fileType: 'question' },
    data: { content: `${answered(md, 'A。理由: 漏れ印-回答')}\n漏れ印-回答後の質問` },
  });
  await tr(id, s, 'question_resolved', { meta: { sourceLabel: PROXY, selections } });
  await db.workflowFile.create({
    data: { taskId: id, fileType: 'plan', content: '漏れ印-計画', sha256: 'x', sizeBytes: 1 },
  });
  await db.task.update({ where: { id }, data: { description: '漏れ印-説明' } });
  await resume(id);
}

/** Intake answer: append (version 1), archive (version 2), then the transition. */
async function answerIntake(id: number, md = PLAIN, s = 15) {
  const appended = `${md}\n\n## 回答（${PROXY}）\nA。漏れ印-回答\n漏れ印-回答後の質問`;
  await version(id, s - 2, md);
  await version(id, s - 1, appended);
  await db.workflowFile.deleteMany({ where: { taskId: id, fileType: 'question' } });
  await tr(id, s, 'intake_question_answered', { meta: { sourceLabel: PROXY, selections } });
  await db.workflowFile.create({
    data: { taskId: id, fileType: 'plan', content: '漏れ印-計画', sha256: 'x', sizeBytes: 1 },
  });
  await db.task.update({ where: { id }, data: { description: '漏れ印-説明' } });
  await resume(id);
}

/** A pause the operator answered before any pass. */
async function missedTask(md = PLAIN) {
  const t = await waiting(md);
  await answerContinuation(t.id, md);
  return t;
}

beforeEach(async () => {
  await resetDb();
  prompts.length = 0;
  knowledgeDown = false;
  chooser.mockClear();
  gather.mockClear();
});
afterAll(closeDb);

describe('drafting a missed pause afterwards', () => {
  test.each([
    ['a continuation question', 'file_saved:question', answerContinuation],
    ['an intake question with two versions', 'intake_question', answerIntake],
  ])('%s is judged from the pre-answer text only', async (_name, cause, answerIt) => {
    const id = await task('awaiting_question');
    await current(id, PLAIN);
    await pause(id, 10, cause);
    await answerIt(id);
    const result = await pass(1000);
    expect(result).toMatchObject({ missed: 1, backfilled: 1, generated: 0, judged: 0 });
    const [row] = await shadows();
    expect(row).toMatchObject({
      state: 'judged',
      status: 'executed',
      backfilled: true,
      answeredAt: at(15).toISOString(),
      questionIds: ['Q1'],
      verdicts: {
        withKnowledge: { verdict: 'match' },
        withoutKnowledge: { verdict: 'mismatch' },
      },
    });
    const inputs = [...prompts, ...gather.mock.calls.map((c) => String(c[0].text))];
    expect(inputs.length).toBeGreaterThanOrEqual(3);
    for (const input of inputs) for (const leak of LEAKS) expect(input).not.toContain(leak);
    expect(gather.mock.calls[0][0].asOf).toEqual(at(10));
    expect((await pass(2000)).backfilled).toBe(0);
    expect(chooser).toHaveBeenCalledTimes(2);
  });

  test('the answer is not drafted before it has settled', async () => {
    const { id } = await missedTask();
    await pass(1000);
    await db.assistantAction.deleteMany();
    await tr(id, 2000, 'question_resolved', { meta: { sourceLabel: PROXY, selections } });
    chooser.mockClear();
    expect((await pass(2010)).backfilled).toBe(0);
    expect(chooser).not.toHaveBeenCalled();
  });

  type Break = (id: number) => Promise<unknown>;
  const setVersions = async (id: number, entries: [number, string][]) => {
    await db.workflowFileVersion.deleteMany({ where: { taskId: id } });
    for (const [s, content] of entries) await version(id, s, content);
  };
  test.each<[string, Break]>([
    [
      'ambiguous_version',
      (id) =>
        setVersions(id, [
          [15, PLAIN],
          [15, `${PLAIN}x`],
        ]),
    ],
    [
      'no_version',
      async (id) => {
        await setVersions(id, []);
        await db.workflowFile.deleteMany({ where: { taskId: id, fileType: 'question' } });
      },
    ],
    ['empty', (id) => setVersions(id, [[15, '  ']])],
    ['answer_included', (id) => setVersions(id, [[15, answered(PLAIN, 'A')]])],
    ['broken_options', (id) => setVersions(id, [[15, '```json:options\n{oops']])],
    [
      'question_replaced',
      (id) =>
        setVersions(id, [
          [12, '# 別の質問'],
          [15, PLAIN],
        ]),
    ],
  ])('%s: no draft, the reason is recorded and it is never judged', async (reason, breakIt) => {
    const { id } = await missedTask();
    await breakIt(id);
    expect((await pass(1000)).backfilled).toBe(0);
    const [row] = await shadows();
    expect(row).toMatchObject({ state: 'missed', preAnswerError: reason, variants: null });
    await pass(2000);
    expect((await shadows())[0].raw).toBe(row.raw);
    expect(chooser).not.toHaveBeenCalled();
  });

  test('an unreadable row does not hold back a readable one', async () => {
    const bad = await missedTask();
    await setVersions(bad.id, [[15, '  ']]);
    await missedTask();
    expect((await pass(1000)).backfilled).toBe(1);
    expect((await shadows()).map((r) => r.state)).toEqual(['missed', 'judged']);
  });

  test.each<[string, Deps]>([
    [
      'model_unavailable',
      {
        chooser: async () => {
          throw new Error('down');
        },
      },
    ],
    [
      'lessons_unavailable',
      { lessonsReader: async () => ({ status: 'unavailable' as const, reason: 'x' }) },
    ],
    ['evidence_unavailable', {}],
  ])('%s: nothing is stored and a later pass judges it', async (reason, over) => {
    await missedTask();
    await pass(1000, { chooser: async () => Promise.reject(new Error('down')) });
    const [before] = await shadows();
    expect(before.state).toBe('missed');
    knowledgeDown = reason === 'evidence_unavailable';
    expect((await pass(2000, over)).backfilled).toBe(0);
    expect((await shadows())[0].raw).toBe(before.raw);
    knowledgeDown = false;
    expect((await pass(3000)).backfilled).toBe(1);
  });

  test('rows that keep failing do not starve the ones behind them', async () => {
    const tasks = [];
    for (let i = 0; i < 4; i++) tasks.push(await missedTask(`# 問題${i}番\n${PLAIN}`));
    const seen: string[] = [];
    const down = async ({ prompt }: { prompt: string }) => {
      seen.push(prompt);
      throw new Error('down');
    };
    await pass(1000, { chooser: down });
    await pass(2000, { chooser: down });
    for (let i = 0; i < 4; i++) expect(seen.some((p) => p.includes(`問題${i}番`))).toBe(true);
    expect(seen).toHaveLength(6);
  });

  test('a row rewritten while drafting keeps the earlier content', async () => {
    await missedTask();
    let other = '';
    const result = await pass(1000, {
      chooser: async (input) => {
        const row = await db.assistantAction.findFirstOrThrow({
          where: { capabilityId: 'supervision.shadow-answer' },
        });
        other = JSON.stringify({ ...JSON.parse(row.resultJson!), closedReason: 'superseded' });
        await db.assistantAction.update({ where: { id: row.id }, data: { resultJson: other } });
        return chooser(input);
      },
    });
    expect(result.backfilled).toBe(0);
    expect((await shadows())[0].raw).toBe(other);
  });

  test('the answer record cannot be saved: stays missed, judged later', async () => {
    await missedTask();
    await pass(1000, { chooser: async () => Promise.reject(new Error('down')) });
    await db.assistantAction.deleteMany({ where: { capabilityId: 'supervision.answer-record' } });
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_rec BEFORE INSERT ON "AssistantAction" WHEN NEW."capabilityId" = 'supervision.answer-record' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    try {
      expect((await pass(2000)).backfilled).toBe(0);
      expect((await shadows())[0].state).toBe('missed');
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_rec');
    }
    expect((await pass(3000)).backfilled).toBe(1);
  });
});

describe('the per-pass draft limit', () => {
  test('waiting pauses go first and the rest of three backfills', async () => {
    for (let i = 0; i < 3; i++) await missedTask();
    await waiting();
    await waiting();
    expect(await pass(1000)).toMatchObject({ generated: 2, backfilled: 1 });
    expect(chooser.mock.calls.length).toBeLessThanOrEqual(6);
  });

  test('three waiting pauses leave no room for a backfill', async () => {
    await missedTask();
    for (let i = 0; i < 3; i++) await waiting();
    expect(await pass(1000)).toMatchObject({ generated: 3, backfilled: 0 });
    expect(chooser).toHaveBeenCalledTimes(6);
  });

  test('drafts whose save failed still use up the backfill room', async () => {
    await missedTask();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await waiting()).id);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_save BEFORE INSERT ON "AssistantAction" WHEN NEW."capabilityId" = 'supervision.shadow-answer' AND NEW."taskId" IN (${ids.join(',')}) BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    try {
      expect(await pass(1000)).toMatchObject({ generated: 0, backfilled: 0 });
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_save');
    }
    expect(chooser).toHaveBeenCalledTimes(6);
  });

  /** Makes every shadow row insert fail while `step` runs. */
  const withFailingSaves = async (step: () => Promise<void>) => {
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_all BEFORE INSERT ON "AssistantAction" WHEN NEW."capabilityId" = 'supervision.shadow-answer' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    try {
      await step();
    } finally {
      await db.$executeRawUnsafe('DROP TRIGGER fail_all');
    }
  };
  const waitingTasks = async (count: number) => {
    for (let i = 0; i < count; i++) await waiting(`# 問題${i}番\n${PLAIN}`);
  };

  // Two model calls per draft, so three drafts are six calls.
  test.each([4, 7])('%d waiting pauses whose saves all fail draft only three', async (count) => {
    await waitingTasks(count);
    await withFailingSaves(async () => {
      expect((await pass(1000)).generated).toBe(0);
    });
    expect(chooser).toHaveBeenCalledTimes(6);
  });

  test('a first draft that fails to save still counts toward the three', async () => {
    await waitingTasks(4);
    let saves = 0;
    const beforeSave = async () => {
      if (++saves === 1) throw new Error('save failed');
    };
    expect((await pass(1000, { beforeSave })).generated).toBe(2);
    expect(chooser).toHaveBeenCalledTimes(6);
  });

  test('discarded drafts count toward the three', async () => {
    await waitingTasks(4);
    let rewrites = 0;
    await pass(1000, {
      chooser: async (input) => {
        await db.workflowFile.updateMany({
          where: { fileType: 'question' },
          data: { content: `${PLAIN}\n差し替え${++rewrites}` },
        });
        return chooser(input);
      },
    });
    expect(chooser).toHaveBeenCalledTimes(6);
    expect(await shadows()).toEqual([]);
  });

  test('ineligible pauses use up none of the three', async () => {
    for (let i = 0; i < 2; i++) await waiting(answered(PLAIN, 'A'));
    await waitingTasks(3);
    expect((await pass(1000)).generated).toBe(3);
  });

  test('waiting pauses that keep failing take turns across passes', async () => {
    await waitingTasks(4);
    const beforeSave = async () => {
      throw new Error('save failed');
    };
    await pass(1000, { beforeSave });
    expect(chooser).toHaveBeenCalledTimes(6);
    await pass(2000, { beforeSave });
    expect(chooser).toHaveBeenCalledTimes(12);
    for (let i = 0; i < 4; i++) expect(prompts.some((p) => p.includes(`問題${i}番`))).toBe(true);
  });

  test('four missed pauses are drafted three and then one', async () => {
    for (let i = 0; i < 4; i++) await missedTask();
    expect((await pass(1000)).backfilled).toBe(3);
    expect((await pass(2000)).backfilled).toBe(1);
    expect((await pass(3000)).backfilled).toBe(0);
    expect(chooser).toHaveBeenCalledTimes(8);
  });
});

describe('a pending draft is judged after the answer', () => {
  test.each([
    ['question_resolved', 'file_saved:question', answerContinuation],
    ['intake_question_answered', 'intake_question', answerIntake],
  ])('%s', async (_name, cause, answerIt) => {
    const id = await task('awaiting_question');
    await current(id, PLAIN);
    await pause(id, 10, cause);
    expect((await pass(20)).generated).toBe(1);
    await answerIt(id, PLAIN, 100);
    expect((await pass(110)).judged).toBe(0);
    expect((await shadows())[0].state).toBe('pending');
    expect((await pass(1000)).judged).toBe(1);
    expect((await shadows())[0]).toMatchObject({
      state: 'judged',
      verdicts: { withKnowledge: { verdict: 'match' } },
    });
  });

  test('missed 行の判定でも deviations が保存される', async () => {
    const id = await task('awaiting_question');
    await current(id, PLAIN);
    await pause(id, 10);
    await answerContinuation(id, PLAIN, 15);
    await pass(1000);
    const [row] = await shadows();
    expect(row).toMatchObject({ state: 'judged', backfilled: true });
    expect(row.deviations.withKnowledge.map((d: { kind: string }) => d.kind)).toEqual(['match']);
  });
});
