/**
 * file-split-sqlite.test（#1632）: 大きさの質問への keep / revise の回答が、実際の
 * SQLite のトランザクションで原子的に保存されることを確かめる。記録の書き込みを
 * クエリの境界で失敗させ、状態・判断の記録・回答の記録が回答前と同じかを見る。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const PREFIX = 'rapitas-file-split-sqlite-';
const dir = mkdtempSync(join(tmpdir(), PREFIX));
const dbPath = join(dir, 'test.db');
const initializer = new Database(dbPath);
initializer.exec(SQLITE_INIT_SQL);
initializer.close();
const baseDb = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
let failCause: string | null = null;
const db = baseDb.$extends({
  query: {
    workflowTransition: {
      async create({ args, query }) {
        if (failCause && args.data.cause === failCause) throw new Error('injected write failure');
        return query(args);
      },
    },
  },
});
const createLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../../../../config', () => ({ prisma: db, createLogger }));
mock.module('../../../../../config/database', () => ({ prisma: db }));
mock.module('../../../../../config/logger', () => ({ createLogger }));
const redispatch = mock(async (_taskId: number) => undefined);
mock.module('../../../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: redispatch,
  triggerReExecutionAfterAnswer: async () => undefined,
}));

const { applyQuestionAnswerByKind } =
  await import('../../../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const part = (n: number) => ({
  title: `部${n}`,
  scope: 's',
  files: [`rapitas-backend/services/p${n}/a.ts`],
  purposeIds: [`files-${n}`],
  acceptanceCriteria: [],
  dependsOn: n === 1 ? [] : [0],
});

/** A task parked on the size question, as raiseFileSplitQuestion leaves it. */
async function parked(
  previousStatus: 'plan_created' | 'research_done',
  parts = [part(1), part(2)],
) {
  const task = await db.task.create({
    data: {
      title: 'sqlite fixture',
      description: '説明',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
    },
  });
  await db.workflowTransition.create({
    data: {
      taskId: task.id,
      fromStatus: previousStatus,
      toStatus: 'awaiting_question',
      actor: 'system',
      cause: 'task_fit_file_split_question',
      phase: 'plan',
      metadata: JSON.stringify({
        previousStatus,
        kind: 'execution_continuation',
        fileSplit: { stage: 'plan', parts, reasons: [], metrics: null },
      }),
    },
  });
  return task.id;
}

const answer = (taskId: number, selectedKey: string) =>
  applyQuestionAnswerByKind({
    taskId,
    actor: 'user',
    selections: [{ questionId: 'file_split', selectedKey }],
  });
const causes = async (taskId: number) =>
  (await db.workflowTransition.findMany({ where: { taskId }, select: { cause: true } })).map(
    (r) => r.cause,
  );

beforeEach(async () => {
  failCause = null;
  redispatch.mockClear();
  await db.workflowTransition.deleteMany();
  await db.workflowFileVersion.deleteMany();
  await db.workflowFile.deleteMany();
  await db.task.deleteMany();
});
afterAll(async () => {
  await db.$disconnect();
  const target = resolve(dir);
  if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith(PREFIX)) {
    throw Error('Unsafe test cleanup path');
  }
  rmSync(target, { recursive: true, force: true });
});

describe('SQLite での keep の原子性', () => {
  test.each(['task_fit_split_declined', 'question_resolved'])(
    '%s の書き込みが失敗したら状態も判断の記録も残らない',
    async (cause) => {
      const id = await parked('plan_created');
      failCause = cause;
      await expect(answer(id, 'keep')).rejects.toThrow();
      const task = await db.task.findUniqueOrThrow({ where: { id } });
      expect(task.workflowStatus).toBe('awaiting_question');
      expect(await causes(id)).toEqual(['task_fit_file_split_question']);
      expect(redispatch).not.toHaveBeenCalled();
      failCause = null;
      expect(await answer(id, 'keep')).toMatchObject({ toStatus: 'plan_created' });
      expect(await causes(id)).toEqual(
        expect.arrayContaining(['task_fit_split_declined', 'question_resolved']),
      );
    },
  );

  test('成功すれば状態・判断の記録・回答の記録がそろう', async () => {
    const id = await parked('plan_created');
    expect(await answer(id, 'keep')).toMatchObject({ toStatus: 'plan_created' });
    const task = await db.task.findUniqueOrThrow({ where: { id } });
    expect(task.workflowStatus).toBe('plan_created');
    expect((await causes(id)).filter((c) => c === 'task_fit_split_declined')).toHaveLength(1);
    expect(redispatch).toHaveBeenCalledTimes(1);
  });
});

describe('SQLite での調査段階の revise の原子性', () => {
  test('回答の記録が失敗したら見直しの指示も状態も残らない', async () => {
    // revise is offered when the files cannot be divided.
    const id = await parked('research_done', []);
    failCause = 'question_resolved';
    await expect(answer(id, 'revise')).rejects.toThrow();
    const task = await db.task.findUniqueOrThrow({ where: { id } });
    expect(task.workflowStatus).toBe('awaiting_question');
    expect(task.description).toBe('説明');
    failCause = null;
    expect(await answer(id, 'revise')).toMatchObject({ toStatus: 'research_done' });
    const after = await db.task.findUniqueOrThrow({ where: { id } });
    expect(after.description).toContain('大きさの確認');
  });
});
