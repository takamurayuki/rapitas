/**
 * ask-rapi-service.fixture
 *
 * Shared setup of the mid-run question tests (task 1605) on a real SQLite
 * database: a temporary database with its cleanup, the logger and database
 * mocks, and a fake implementer that follows its instructions. ラピ is replaced
 * through `deps.answer`. Holds no assertions.
 */
import { afterAll, beforeEach, mock, setDefaultTimeout } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';
import type { AnswerRecord } from '../answer-records/answer-record-types';
import type { AskRapiDb, AskRapiDeps, RapiAnswerReply } from './ask-rapi-service';

/** Does nothing; also the executor of a promise that never settles. */
export const noop = () => {};

/** Start-up setting with one delegated kind. */
export const ENV = { RAPITAS_RAPI_DELEGATION_KINDS: 'design_choice' };

/**
 * A question as the implementer writes it.
 *
 * @param body - Prose above the options block. / 本文
 * @param extra - Extra fields of the one question. / 質問に足す項目
 * @returns The Markdown. / 質問の Markdown
 */
export const question = (body = '待ち方を決めたい。', extra: Record<string, unknown> = {}) =>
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

/**
 * ラピ choosing one option.
 *
 * @param key - Chosen option. / 選んだキー
 * @param questionId - Question answered. / 質問ID
 * @returns The reply. / ラピの返事
 */
export const reply = (key = 'A', questionId = 'Q1'): RapiAnswerReply => ({
  outcome: 'answered',
  selections: [{ questionId, selectedKey: key, reason: '計画のとおり' }],
  decisionText: `${key} を選ぶ。根拠なし`,
});

/**
 * A shadow answer record of 1603 for the same task.
 *
 * @param taskId - Task of the record. / タスク
 * @returns The record, key `answer:1`. / 回答の記録
 */
export const answerRecordOf = (taskId: number): AnswerRecord => ({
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
});

/**
 * Create the temporary database, mock logger and database, and load the service.
 * Registers the cleanup hooks; call once at the top level of a test file.
 *
 * @param prefix - Prefix of the temporary directory. / 一時ディレクトリの接頭辞
 * @returns The database, the service functions and the helpers. / DB とヘルパー
 * @throws When the database cannot be created. / DB を作れないとき
 */
export async function setupAskRapiDb(prefix: string) {
  setDefaultTimeout(60_000);
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, 'test.db');
  const init = new Database(dbPath);
  init.exec(SQLITE_INIT_SQL);
  init.close();
  const db = new PrismaClient({
    datasources: { db: { url: `file:${dbPath.replace(/\\/g, '/')}` } },
  });
  const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
  mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
  mock.module('../../../config/database', () => ({ prisma: db }));
  // After the mocks, so the service never loads the real database.
  const { startAsk, getAsk } = await import('./ask-rapi-service');
  const askDb = db as unknown as AskRapiDb;

  afterAll(async () => {
    await db.$disconnect();
    const target = resolve(dir);
    if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith(prefix))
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
    // eslint-disable-next-line local/no-unguarded-task-delete -- throwaway database in a temp dir
    await db.task.deleteMany();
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
      data: { configId: config.id, status: 'running', mode: 'workflow-implementer' },
    });
    const run = await db.agentExecution.create({
      data: {
        sessionId: session.id,
        command: 'implement',
        status: 'running',
        startedAt: new Date(),
      },
    });
    return { taskId: task.id, sessionId: session.id, executionId: run.id };
  }

  const deps = (over: Partial<AskRapiDeps> = {}): AskRapiDeps => ({
    db: askDb,
    // Short, so a question ラピ never answers settles within the test run.
    timeoutMs: 3_000,
    env: ENV,
    isStopping: async () => false,
    answer: async () => reply(),
    ...over,
  });

  /** The implementer as instructed: ask, poll, and write question.md unless answered. */
  async function fakeImplementer(taskId: number, content: string, d: AskRapiDeps) {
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
  /** Makes every insert of an answer record fail until the next test. */
  const failAskInsert = () =>
    db.$executeRawUnsafe(
      `CREATE TRIGGER fail_ask_insert BEFORE INSERT ON "AssistantAction" WHEN NEW."capabilityId" = 'supervision.answer-record' BEGIN SELECT RAISE(ABORT, 'down'); END`,
    );

  return {
    db,
    askDb,
    startAsk,
    getAsk,
    activate,
    runningTask,
    deps,
    fakeImplementer,
    askRows,
    pauses,
    questionFiles,
    failAskInsert,
  };
}
