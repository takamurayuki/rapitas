/**
 * delegation-skip-record.test
 *
 * Task 2292 on a real SQLite database: what one delegation pass records about a
 * question it leaves to a person. The answer entry is a stand-in; no server, no
 * model. Counting the records is covered by the route test.
 */
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

// Real SQLite writes on a loaded Windows host exceed bun's 5s default.
setDefaultTimeout(60_000);
const dir = mkdtempSync(join(tmpdir(), 'rapitas-delegation-skip-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const raw = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});

const SKIP = 'supervision.delegation-skip';
let failCreate = false;
let failRead = false;
let failures = 0;
const db = raw.$extends({
  query: {
    assistantAction: {
      async create({ args, query }) {
        if (failCreate && args.data.capabilityId === SKIP) {
          failures += 1;
          throw Error('write down');
        }
        return query(args);
      },
      async findMany({ args, query }) {
        if (failRead && args?.where?.capabilityId === SKIP) {
          failures += 1;
          throw Error('read down');
        }
        return query(args);
      },
    },
  },
});
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../config', () => ({ prisma: db, createLogger: () => logger, logger }));

const files = await import('../../workflow/workflow-file-utils');
const { computeCriteriaRevision } = await import('../../task/task-criteria-revision');
const { reviewQuestion } = await import('../../workflow/research-criteria-question');
const { runDelegationPass } = await import('./delegation-pass');
const shadowDb = db as unknown as import('../shadow/shadow-types').ShadowDb;

afterAll(async () => {
  await raw.$disconnect();
  const target = resolve(dir);
  if (
    dirname(target) !== resolve(tmpdir()) ||
    !basename(target).startsWith('rapitas-delegation-skip-')
  ) {
    throw Error('Unsafe test cleanup path');
  }
  rmSync(target, { recursive: true, force: true });
});
beforeEach(async () => {
  failCreate = false;
  failRead = false;
  failures = 0;
  await raw.assistantAction.deleteMany();
  await raw.activityLog.deleteMany();
  await raw.workflowTransition.deleteMany();
  await raw.workflowFileVersion.deleteMany();
  await raw.workflowFile.deleteMany();
  await raw.task.deleteMany();
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const LONG_AGO = new Date('2026-11-01T00:00:00Z');
const transition = (
  taskId: number,
  cause: string,
  toStatus: string,
  metadata: object = {},
  createdAt = LONG_AGO,
) =>
  raw.workflowTransition.create({
    data: {
      taskId,
      cause,
      toStatus,
      actor: 'system',
      metadata: JSON.stringify(metadata),
      createdAt,
    },
  });

const shadowRow = (status: string, taskId: number, row: { key: string }) =>
  raw.assistantAction.create({
    data: {
      capabilityId: 'supervision.shadow-answer',
      status,
      taskId,
      argumentsJson: JSON.stringify({ key: row.key }),
      resultJson: JSON.stringify(row),
    },
  });

const commonRow = (taskId: number, pauseId: number) => ({
  version: 1,
  key: `pause:${pauseId}`,
  taskId,
  pauseTransitionId: pauseId,
  category: 'criteria_adoption',
  freeText: false,
  needsHuman: false,
  bodyTruncated: false,
});

/** Twenty completed shadow matches, so that `criteria_adoption` becomes active. */
async function seedBaseline() {
  for (let i = 0; i < 20; i += 1) {
    const task = await raw.task.create({
      data: { title: `base ${i}`, workflowStatus: 'completed' },
    });
    const pause = await transition(task.id, 'file_saved:question', 'awaiting_question');
    await raw.workflowTransition.create({
      data: {
        taskId: task.id,
        cause: 'question_resolved',
        toStatus: 'in_progress',
        actor: 'user',
        metadata: '{"sourceLabel":"answer"}',
        createdAt: LONG_AGO,
      },
    });
    await transition(task.id, 'file_saved:verify', 'completed');
    const match = { verdict: 'match', reason: null };
    await shadowRow('executed', task.id, {
      ...commonRow(task.id, pause.id),
      pausedAt: LONG_AGO.toISOString(),
      state: 'judged',
      questionSha256: null,
      questionIds: ['q'],
      variants: null,
      verdicts: { withKnowledge: match, withoutKnowledge: match },
      closedReason: null,
      answeredAt: LONG_AGO.toISOString(),
      judgedAt: LONG_AGO.toISOString(),
    } as { key: string });
  }
}

const waitingTask = () =>
  raw.task.create({
    data: {
      title: '記録のテスト',
      status: 'in-progress',
      workflowStatus: 'awaiting_question',
      acceptanceCriteria: JSON.stringify(['動く', '速い']),
    },
  });

/** A two-option design question: its kind is not enabled here. */
async function waitingDesignTask(createdAt = new Date()) {
  const task = await waitingTask();
  const block = {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'Q1',
        summary: 'どちらにするか',
        options: [
          { key: 'A', label: 'A案' },
          { key: 'B', label: 'B案' },
        ],
        recommended: 'A',
        recommendedReason: '計画どおり',
      },
    ],
  };
  await files.writeWorkflowFile(
    task.id,
    'question',
    `# 質問\n\n\`\`\`json:options\n${JSON.stringify(block)}\n\`\`\`\n`,
  );
  const pause = await transition(
    task.id,
    'file_saved:question',
    'awaiting_question',
    {},
    createdAt,
  );
  return { taskId: task.id, pauseId: pause.id };
}

/** A criteria question ラピ may answer once it has a draft. */
async function waitingCriteriaTask() {
  const task = await waitingTask();
  const content = reviewQuestion('記録のテスト', ['動く', '速い'], {
    verdict: 'revise',
    findings: [{ index: 0, kind: 'unverifiable', problem: '作業中に確かめられない' }],
    proposed: ['動く', '速い', 'テストが通る'],
  } as Parameters<typeof reviewQuestion>[2]);
  await files.writeWorkflowFile(task.id, 'question', content);
  const pause = await transition(
    task.id,
    'criteria_review_question',
    'awaiting_question',
    { criteriaRevision: computeCriteriaRevision(task) },
    new Date(),
  );
  return { taskId: task.id, pauseId: pause.id };
}

async function addDraft({ taskId, pauseId }: { taskId: number; pauseId: number }) {
  const stored = await raw.workflowFile.findFirstOrThrow({
    where: { taskId, fileType: 'question' },
  });
  const variant = {
    outcome: 'answered',
    reason: null,
    selections: [{ questionId: 'criteria', selectedKey: 'adopt', reason: '指摘を解消する' }],
    text: '',
  };
  await shadowRow('proposed', taskId, {
    ...commonRow(taskId, pauseId),
    pausedAt: new Date().toISOString(),
    state: 'pending',
    questionSha256: sha(stored.content),
    questionIds: ['criteria'],
    variants: { withKnowledge: variant, withoutKnowledge: variant },
    verdicts: null,
    closedReason: null,
    answeredAt: null,
    judgedAt: null,
  } as { key: string });
}

const ENV = { RAPITAS_RAPI_DELEGATION_KINDS: 'criteria_adoption' };
const pass = (env: Record<string, string> = ENV, applyAnswer = async () => {}) =>
  runDelegationPass(shadowDb, { applyAnswer, env, isStopping: async () => false });
const records = async () =>
  (
    await raw.assistantAction.findMany({
      where: { capabilityId: SKIP },
      orderBy: { id: 'asc' },
    })
  ).map((r) => ({
    ...(JSON.parse(r.resultJson ?? '{}') as { reason: string; pauseTransitionId: number }),
    id: r.id,
    key: r.argumentsJson,
    createdAt: r.createdAt,
  }));

describe('delegation skip record', () => {
  test('場面1: kind_disabled の記録が1件残る', async () => {
    await seedBaseline();
    const { taskId, pauseId } = await waitingDesignTask();
    expect((await pass()).skipped).toEqual({ kind_disabled: 1 });
    expect(await records()).toMatchObject([
      { reason: 'kind_disabled', pauseTransitionId: pauseId, taskId, key: `skip:pause:${pauseId}` },
    ]);
  });

  test('本番の影の回答の見回りを起動すると理由が残る', async () => {
    await seedBaseline();
    const { taskId, pauseId } = await waitingDesignTask();
    // A row for the pause already exists, so the scheduler drafts nothing (no model call).
    await shadowRow('executed', taskId, {
      ...commonRow(taskId, pauseId),
      state: 'closed',
    } as { key: string });
    const before = process.env.RAPITAS_RAPI_DELEGATION_KINDS;
    process.env.RAPITAS_RAPI_DELEGATION_KINDS = 'criteria_adoption';
    const scheduler = await import('../shadow/shadow-scheduler');
    try {
      scheduler.startShadowAnswerScheduler(60_000);
      // Polled: calling the pass here would start one without the delegation step.
      for (let i = 0; i < 300 && (await records()).length === 0; i += 1) await Bun.sleep(100);
    } finally {
      scheduler.stopShadowAnswerScheduler();
      if (before === undefined) delete process.env.RAPITAS_RAPI_DELEGATION_KINDS;
      else process.env.RAPITAS_RAPI_DELEGATION_KINDS = before;
    }
    expect(await records()).toMatchObject([
      { reason: 'kind_disabled', pauseTransitionId: pauseId },
    ]);
  });

  test('場面2: 同じ理由なら書き足さない', async () => {
    await seedBaseline();
    await waitingDesignTask();
    await pass();
    const first = await records();
    await pass();
    expect(first).toHaveLength(1);
    expect(await records()).toEqual(first);
  });

  test('場面3: 理由が変わったら新しい理由に更新する', async () => {
    await seedBaseline();
    const waiting = await waitingCriteriaTask();
    await pass();
    const first = await records();
    expect(first).toMatchObject([{ reason: 'no_shadow' }]);
    await addDraft(waiting);
    await raw.task.update({ where: { id: waiting.taskId }, data: { autoRunExcluded: true } });
    await pass();
    expect(await records()).toMatchObject([{ reason: 'excluded', id: first[0].id }]);
  });

  test('場面4: ラピが答えた質問は理由を残さない', async () => {
    await seedBaseline();
    await addDraft(await waitingCriteriaTask());
    expect((await pass()).applied).toBe(1);
    expect(await records()).toEqual([]);
  });

  test('場面5: 有効な種類が無ければ記録しない', async () => {
    await seedBaseline();
    await waitingDesignTask();
    await pass({});
    expect(await records()).toEqual([]);
  });

  test('場面6: 記録の時刻は停止の時刻', async () => {
    await seedBaseline();
    const pausedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await waitingDesignTask(pausedAt);
    await pass();
    expect((await records()).map((r) => r.createdAt)).toEqual([pausedAt]);
  });

  test('停止の遷移が無い質問は記録しない', async () => {
    await seedBaseline();
    await waitingTask();
    expect((await pass()).skipped).toEqual({ no_question: 1 });
    expect(await records()).toEqual([]);
  });

  test('本文の無い停止は no_question を残す', async () => {
    await seedBaseline();
    const task = await waitingTask();
    const pause = await transition(task.id, 'file_saved:question', 'awaiting_question');
    await pass();
    expect(await records()).toMatchObject([{ reason: 'no_question', pauseTransitionId: pause.id }]);
  });

  test('読めない記録は現在の理由で上書きする', async () => {
    await seedBaseline();
    await waitingDesignTask();
    await pass();
    await raw.assistantAction.updateMany({
      where: { capabilityId: SKIP },
      data: { resultJson: '{broken' },
    });
    await pass();
    expect(await records()).toMatchObject([{ reason: 'kind_disabled' }]);
  });

  test('記録の書き込みに失敗しても次の質問を判定する', async () => {
    await seedBaseline();
    await waitingDesignTask();
    await addDraft(await waitingCriteriaTask());
    failCreate = true;
    const result = await pass();
    expect(failures).toBe(1);
    expect(result).toMatchObject({ applied: 1, skipped: { kind_disabled: 1 } });
    expect(await records()).toEqual([]);
  });

  test('記録の読み取りに失敗しても見回りは続く', async () => {
    await seedBaseline();
    await waitingDesignTask();
    await addDraft(await waitingCriteriaTask());
    failRead = true;
    const result = await pass();
    expect(failures).toBe(1);
    expect(result).toMatchObject({ applied: 1, skipped: { kind_disabled: 1 } });
  });
});
