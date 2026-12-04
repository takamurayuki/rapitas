/**
 * ask-rapi-service.sqlite.test
 *
 * Task 1605 end to end on a real SQLite database. ラピ is replaced through
 * `deps.answer`; the implementer is a fake that follows its instructions (POST,
 * poll the GET, and write question.md through `saveQuestion` unless answered).
 * Shows that an answered question adds no question file and no
 * awaiting_question transition, that every other ending falls back to
 * question.md, and that every question is recorded under the answer-record
 * capability of 1603. No server, no model.
 */
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

setDefaultTimeout(60_000);
const dir = mkdtempSync(join(tmpdir(), 'rapitas-ask-rapi-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db }));

const { startAsk, getAsk } = await import('./ask-rapi-service');
const { upsertAnswerRecords } = await import('../answer-records/answer-record-store');
const { readDelegatedAnswers } = await import('../delegation/delegation-demotion');
type Deps = import('./ask-rapi-service').AskRapiDeps;
type Reply = import('./ask-rapi-service').RapiAnswerReply;
type AnswerRecord = import('../answer-records/answer-record-types').AnswerRecord;
type AskDb = import('./ask-rapi-service').AskRapiDb;
const askDb = db as unknown as AskDb;

afterAll(async () => {
  await db.$disconnect();
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith('rapitas-ask-rapi-'))
    throw Error('Unsafe test cleanup path');
  rmSync(target, { recursive: true, force: true });
});
beforeEach(async () => {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_ask_insert');
  await db.assistantAction.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.workflowFile.deleteMany();
  await db.agentExecution.deleteMany();
  await db.agentSession.deleteMany();
  await db.developerModeConfig.deleteMany();
  await db.task.deleteMany();
});

const ENV = { RAPITAS_RAPI_DELEGATION_KINDS: 'design_choice' };
const question = (body = '待ち方を決めたい。', extra: Record<string, unknown> = {}) =>
  `# 実装フェーズからの質問\n\n${body}\n\n\`\`\`json:options\n${JSON.stringify({
    kind: 'execution_continuation',
    questions: [
      {
        id: 'Q1',
        summary: '待ち方を選ぶ',
        options: [
          { key: 'A', label: '短いポーリング' },
          { key: 'B', label: '長い1回の要求' },
        ],
        freeTextRequired: false,
        recommended: 'A',
        recommendedReason: '計画のとおり',
        ...extra,
      },
    ],
  })}\n\`\`\`\n`;
const reply = (key = 'A', questionId = 'Q1'): Reply => ({
  outcome: 'answered',
  selections: [{ questionId, selectedKey: key, reason: '計画のとおり' }],
  decisionText: `${key} を選ぶ。根拠なし`,
});

async function activate(kind = 'design_choice') {
  await db.assistantAction.create({
    data: {
      capabilityId: 'supervision.delegation-state',
      status: 'executed',
      argumentsJson: `delegation-state:${kind}:0`,
      resultJson: JSON.stringify({
        version: 1,
        category: kind,
        state: 'active',
        activationId: `${kind}:0:1`,
        activationTransitionId: 0,
        baseline: { bad: 0, total: 20, keys: [] },
        reason: 'listed',
        at: new Date().toISOString(),
      }),
    },
  });
}

/** A task whose implementer is running, with one running execution. */
async function runningTask() {
  const task = await db.task.create({
    data: { title: '実行中に聞く', status: 'in-progress', workflowStatus: 'in_progress' },
  });
  const config = await db.developerModeConfig.create({ data: { taskId: task.id } });
  const session = await db.agentSession.create({
    data: { configId: config.id, status: 'running' },
  });
  const run = await db.agentExecution.create({
    data: { sessionId: session.id, command: 'implement', status: 'running', startedAt: new Date() },
  });
  return { taskId: task.id, sessionId: session.id, executionId: run.id };
}

const deps = (over: Partial<Deps> = {}): Deps => ({
  db: askDb,
  // Short, so a question ラピ never answers settles within the test run.
  timeoutMs: 3_000,
  env: ENV,
  isStopping: async () => false,
  answer: async () => reply(),
  ...over,
});

/** The implementer as instructed: ask, poll, and write question.md unless answered. */
async function fakeImplementer(taskId: number, content: string, d: Deps) {
  const saveQuestion = mock(async (_c: string) => {});
  const started = await startAsk(taskId, content, d);
  if (!started) throw Error('task missing');
  await started.settled;
  let res = started.response;
  for (let i = 0; i < 13 && res.status === 'pending'; i += 1)
    res = (await getAsk(taskId, res.askId, d))!;
  if (res.status !== 'answered') await saveQuestion(content);
  return { res, saveQuestion };
}

const askRows = async (taskId?: number) =>
  (
    await db.assistantAction.findMany({
      where: { capabilityId: 'supervision.answer-record', ...(taskId ? { taskId } : {}) },
      orderBy: { id: 'asc' },
    })
  ).map((r) => ({ status: r.status, args: r.argumentsJson, record: JSON.parse(r.resultJson!) }));
const pauses = (taskId: number) =>
  db.workflowTransition.count({ where: { taskId, toStatus: 'awaiting_question' } });
const questionFiles = (taskId: number) =>
  db.workflowFile.count({ where: { taskId, fileType: 'question' } });

describe('ask-rapi end to end', () => {
  test('1 a delegated design choice is answered and the implementer continues in place', async () => {
    await activate();
    const { taskId, executionId } = await runningTask();
    const before = { pauses: await pauses(taskId), files: await questionFiles(taskId) };
    const { res, saveQuestion } = await fakeImplementer(taskId, question(), deps());
    expect(res).toMatchObject({
      status: 'answered',
      fallback: 'continue',
      answer: { selections: [{ questionId: 'Q1', selectedKey: 'A' }] },
    });
    expect(saveQuestion).toHaveBeenCalledTimes(0);
    expect(await pauses(taskId)).toBe(before.pauses);
    expect(await questionFiles(taskId)).toBe(before.files);
    expect((await db.task.findUnique({ where: { id: taskId } }))!.workflowStatus).toBe(
      'in_progress',
    );
    const [row] = await askRows(taskId);
    expect(row.status).toBe('executed');
    expect(row.args).toBe(JSON.stringify({ key: `ask:${res.askId}` }));
    expect(row.record).toMatchObject({
      kind: 'ask_rapi',
      outcome: 'answered',
      answeredBy: 'rapi',
      executionId,
      askIndex: 1,
      matchedRecommendation: true,
      answerText: 'A を選ぶ。根拠なし',
    });
    expect(row.record.questions[0].selectedKey).toBe('A');
  });

  test('2 a valid choice other than the recommendation is answered and marked', async () => {
    await activate();
    const { taskId } = await runningTask();
    const { res } = await fakeImplementer(
      taskId,
      question(),
      deps({ answer: async () => reply('B') }),
    );
    expect(res.status).toBe('answered');
    expect((await askRows(taskId))[0].record.matchedRecommendation).toBe(false);
  });

  test.each([
    ['a key outside the options', reply('Z'), 'answer_invalid_choice'],
    ['no choice for the question', reply('A', 'Q9'), 'answer_invalid_choice'],
    ['an empty answer', { outcome: 'answered', selections: [] } as Reply, 'answer_incomplete'],
  ])('3 %s is refused and goes to question.md', async (_n, r, why) => {
    await activate();
    const { taskId } = await runningTask();
    const { res, saveQuestion } = await fakeImplementer(
      taskId,
      question(),
      deps({ answer: async () => r }),
    );
    expect(res).toMatchObject({ status: 'refused', fallback: 'question_md', reason: why });
    expect(res.answer).toBeUndefined();
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    expect((await askRows(taskId))[0]).toMatchObject({
      status: 'refused',
      record: { outcome: 'refused', reason: why },
    });
  });

  test.each([
    ['ラピ throws', async () => Promise.reject(Error('down'))],
    [
      'ラピ reports the model unavailable',
      async (): Promise<Reply> => ({
        outcome: 'escalate',
        reason: 'model_unavailable',
        selections: [],
      }),
    ],
  ])('4 %s: unavailable, the old question.md path, recorded', async (_n, answer) => {
    await activate();
    const { taskId } = await runningTask();
    const { res, saveQuestion } = await fakeImplementer(taskId, question(), deps({ answer }));
    expect(res).toMatchObject({
      status: 'unavailable',
      fallback: 'question_md',
      reason: 'model_unavailable',
    });
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    expect((await askRows(taskId))[0].record.outcome).toBe('unavailable');
  });

  test.each([
    ['the kind is not listed', {}, question(), 'kind_disabled'],
    [
      'an excluded word',
      { active: true },
      question('古い行を削除するか決めたい。'),
      'irreversible',
    ],
    [
      'an option routed to the planner',
      { active: true },
      question().replace(
        '"label":"長い1回の要求"',
        '"label":"長い1回の要求","planImpact":"approach"',
      ),
      'revision_route',
    ],
  ])('5 %s: refused at once, ラピ never asked, recorded', async (_n, opt, content, why) => {
    if ((opt as { active?: boolean }).active) await activate();
    const { taskId } = await runningTask();
    const answer = mock(async () => reply());
    const { res, saveQuestion } = await fakeImplementer(taskId, content, deps({ answer }));
    expect(res).toMatchObject({ status: 'refused', reason: why, fallback: 'question_md' });
    expect(answer).toHaveBeenCalledTimes(0);
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    expect((await askRows(taskId))[0].record).toMatchObject({ outcome: 'refused', reason: why });
  });

  test('6 no answer by the deadline times out, and a late answer changes nothing', async () => {
    await activate();
    const { taskId } = await runningTask();
    let deliver: (r: Reply) => void = noop;
    const late = new Promise<Reply>((r) => (deliver = r));
    const { res, saveQuestion } = await fakeImplementer(
      taskId,
      question(),
      deps({ answer: () => late, timeoutMs: 30 }),
    );
    expect(res).toMatchObject({
      status: 'timed_out',
      reason: 'deadline_passed',
      fallback: 'question_md',
    });
    expect(saveQuestion).toHaveBeenCalledTimes(1);
    deliver(reply());
    await new Promise((r) => setTimeout(r, 20));
    expect((await askRows(taskId))[0]).toMatchObject({
      status: 'refused',
      record: { outcome: 'timed_out' },
    });
    expect((await getAsk(taskId, res.askId, deps()))!.status).toBe('timed_out');
  });

  test('7 a pending row left past its deadline by a restart reads as timed_out', async () => {
    await activate();
    const { taskId } = await runningTask();
    const never = new Promise<Reply>(noop);
    const started = (await startAsk(
      taskId,
      question(),
      deps({ answer: () => never, timeoutMs: 60_000 }),
    ))!;
    expect(started.response.status).toBe('pending');
    const later = () => new Date(Date.now() + 120_000);
    const res = (await getAsk(taskId, started.response.askId, deps({ now: later })))!;
    expect(res).toMatchObject({ status: 'timed_out', reason: 'deadline_passed' });
    expect((await askRows(taskId))[0].status).toBe('refused');
  });

  test('8 the fourth question of one execution is refused without asking; a new execution counts afresh', async () => {
    await activate();
    const { taskId, sessionId } = await runningTask();
    const answer = mock(async () => reply());
    for (let i = 0; i < 3; i += 1)
      expect(
        (await fakeImplementer(taskId, question(`質問 ${i}`), deps({ answer }))).res.status,
      ).toBe('answered');
    const fourth = await fakeImplementer(taskId, question('質問 3'), deps({ answer }));
    expect(fourth.res).toMatchObject({ status: 'refused', reason: 'ask_limit_reached' });
    expect(answer).toHaveBeenCalledTimes(3);
    await db.agentExecution.updateMany({ data: { status: 'completed' } });
    await db.agentExecution.create({
      data: {
        sessionId,
        command: 'implement',
        status: 'running',
        startedAt: new Date(),
        createdAt: new Date(Date.now() + 1000),
      },
    });
    expect((await fakeImplementer(taskId, question('次の実行'), deps({ answer }))).res.status).toBe(
      'answered',
    );
  });

  test('8 two receipts at once at the limit: only one gets in', async () => {
    await activate();
    const { taskId } = await runningTask();
    const never = () => new Promise<Reply>(noop); // settles as timed_out after timeoutMs
    for (let i = 0; i < 2; i += 1)
      await startAsk(taskId, question(`前 ${i}`), deps({ answer: never }));
    let second: Promise<unknown> = Promise.resolve();
    const first = startAsk(
      taskId,
      question('同時 1'),
      deps({
        answer: never,
        hooks: {
          afterRead: async () => {
            second = startAsk(taskId, question('同時 2'), deps({ answer: never }));
          },
        },
      }),
    );
    await first;
    await second;
    const reasons = (await askRows(taskId)).map((r) => r.record.reason);
    expect(reasons.filter((r) => r === 'ask_limit_reached')).toHaveLength(1);
    expect(
      await db.assistantAction.count({
        where: { capabilityId: 'supervision.answer-record', status: 'proposed' },
      }),
    ).toBe(3);
  });

  test('9 the same body re-sent while pending returns the same ask and adds no row', async () => {
    await activate();
    const { taskId } = await runningTask();
    const never = () => new Promise<Reply>(noop); // settles as timed_out after timeoutMs
    const a = (await startAsk(taskId, question(), deps({ answer: never })))!;
    const b = (await startAsk(taskId, question(), deps({ answer: never })))!;
    expect(b.response.askId).toBe(a.response.askId);
    expect(await askRows(taskId)).toHaveLength(1);
  });

  test('10 excluded while ラピ thinks: refused with task_state_changed', async () => {
    await activate();
    const { taskId } = await runningTask();
    const answer = async () => {
      await db.task.update({ where: { id: taskId }, data: { autoRunExcluded: true } });
      return reply();
    };
    const { res } = await fakeImplementer(taskId, question(), deps({ answer }));
    expect(res).toMatchObject({ status: 'refused', reason: 'task_state_changed' });
  });

  test('11 a failed write at receipt: unavailable / record_failed, ラピ never asked', async () => {
    await activate();
    const { taskId } = await runningTask();
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_ask_insert BEFORE INSERT ON "AssistantAction" WHEN NEW."capabilityId" = 'supervision.answer-record' BEGIN SELECT RAISE(ABORT, 'down'); END`,
    );
    const answer = mock(async () => reply());
    const { res, saveQuestion } = await fakeImplementer(taskId, question(), deps({ answer }));
    expect(res).toMatchObject({
      status: 'unavailable',
      reason: 'record_failed',
      fallback: 'question_md',
    });
    expect(answer).toHaveBeenCalledTimes(0);
    expect(saveQuestion).toHaveBeenCalledTimes(1);
  });

  test('12 answers stay out of the demotion: no delegated-answer row, state rows unchanged', async () => {
    await activate();
    const { taskId } = await runningTask();
    const states = await db.assistantAction.findMany({
      where: { capabilityId: 'supervision.delegation-state' },
    });
    await fakeImplementer(taskId, question(), deps());
    expect(
      await db.assistantAction.count({ where: { capabilityId: 'supervision.delegated-answer' } }),
    ).toBe(0);
    expect(
      await db.assistantAction.findMany({
        where: { capabilityId: 'supervision.delegation-state' },
      }),
    ).toEqual(states);
    const state = JSON.parse(states[0].resultJson!);
    expect(
      await readDelegatedAnswers(db as never, 'design_choice', state, new Date()),
    ).toHaveLength(0);
  });

  test('13 the answer records of 1603 saved for the same task leave the ask row alone', async () => {
    await activate();
    const { taskId } = await runningTask();
    await fakeImplementer(taskId, question(), deps());
    const before = await askRows(taskId);
    const record = {
      version: 1,
      key: 'answer:1',
      taskId,
      pauseTransitionId: null,
      answerTransitionIds: [1],
      answerCause: 'question_resolved',
      answeredAt: new Date().toISOString(),
      answeredBy: 'human',
      category: 'design_choice',
      questionKind: null,
      questions: null,
      answerText: null,
      reason: null,
      splitDeclined: false,
      revisionRequested: false,
      outcome: {
        reQuestioned: null,
        bounceCount: null,
        completed: null,
        observedAt: new Date().toISOString(),
      },
      unknownFields: [],
      unknownReasons: {},
    } as AnswerRecord;
    expect(await upsertAnswerRecords(db as never, [record])).toEqual({
      created: 1,
      updated: 0,
      failed: 0,
    });
    const after = await askRows(taskId);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
  });

  test('a task that does not exist yields null (404)', async () => {
    expect(await startAsk(999_999, question(), deps())).toBeNull();
    expect(await getAsk(999_999, 'nope', deps())).toBeNull();
  });
});
