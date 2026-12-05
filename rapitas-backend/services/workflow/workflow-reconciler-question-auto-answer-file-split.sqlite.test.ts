/**
 * ファイル件数の質問への時間切れ回答を、実際の回答経路と一時 SQLite で確認する。
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';
import {
  fileDigest,
  seedFileSplitQuestion,
  FILE_SPLIT_REASON,
} from './question-timeout/question-timeout.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const config = { ...(await import('../../config')) };
let beforeTransaction: (() => Promise<unknown>) | undefined;
mock.module('../../config', () => ({
  ...config,
  prisma: new Proxy(db, {
    get(target, key, receiver) {
      if (key !== '$transaction') return Reflect.get(target, key, receiver);
      return async (callback: Parameters<typeof db.$transaction>[0]) => {
        const hook = beforeTransaction;
        beforeTransaction = undefined;
        await hook?.();
        return db.$transaction(callback);
      };
    },
  }),
}));
const redispatch = mock(async (_id: number) => undefined);
mock.module('../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerRedispatchAfterResume: redispatch,
  triggerReExecutionAfterAnswer: redispatch,
}));
const { realtimeService } = await import('../communication/realtime-service');
realtimeService.broadcast = mock(() => undefined);
const records = { ...(await import('./question-timeout/question-timeout-pass-records')) };
let beforeNotice: (() => Promise<unknown>) | undefined;
mock.module('./question-timeout/question-timeout-pass-records', () => ({
  ...records,
  async notifyOnce(...args: Parameters<typeof records.notifyOnce>) {
    await beforeNotice?.();
    return records.notifyOnce(...args);
  },
}));
const { healStaleQuestionAutoAnswer } = await import('./workflow-reconciler-question-auto-answer');
const { applyQuestionAnswerByKind } =
  await import('../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const dir = mkdtempSync(join(tmpdir(), 'rapitas-qt-split-'));
const oldDir = process.env.RAPITAS_DATA_DIR;
const oldOverride = process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
const now = new Date();
const scan = (minutes = 16) =>
  healStaleQuestionAutoAnswer(new Date(now.getTime() + minutes * 60_000));
const seed = (stage?: 'plan' | 'research', recommended?: string) =>
  seedFileSplitQuestion(db, now, stage, recommended);
const heading = '## 自動採用（無応答タイムアウト）';
const adoptedCause = 'question_auto_adopted';
const notifiedCause = 'question_timeout_notified';

beforeEach(async () => {
  beforeTransaction = undefined;
  beforeNotice = undefined;
  process.env.RAPITAS_DATA_DIR = dir;
  delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  writeFileSync(
    join(dir, '.question-auto-answer.json'),
    JSON.stringify({ enabled: true, enabledAt: 0 }),
  );
  await db.task.updateMany({ data: { workflowStatus: 'completed' } });
  redispatch.mockClear();
});
afterEach(async () => {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_timeout_adoption');
  if (oldDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = oldDir;
  if (oldOverride === undefined) delete process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS;
  else process.env.RAPITAS_QUESTION_AUTO_ANSWER_MS = oldOverride;
});
afterAll(async () => {
  await dispose();
  rmSync(dir, { recursive: true, force: true });
});

const state = (id: number) => db.task.findUniqueOrThrow({ where: { id } });
const artifact = (id: number) => db.workflowFile.findUniqueOrThrow({ where: { id } });
const rows = (taskId: number, cause: string) =>
  db.workflowTransition.findMany({ where: { taskId, cause }, orderBy: { id: 'asc' } });
const notices = (taskId: number, type: string) =>
  db.notification.findMany({
    where: { link: `/?panel=${taskId}`, metadata: { contains: `"${type}"` } },
  });
const selections = (selectedKey: string) => [{ questionId: 'file_split', selectedKey }];
const humanKeep = (taskId: number) =>
  applyQuestionAnswerByKind({
    taskId,
    actor: 'user',
    selections: selections('keep'),
    answer: '続行',
  });

test('分割の推奨 keep は14分では待機し、16分後に計画段階へ復帰する', async () => {
  const { task, file, pause, plan } = await seed();
  expect(await scan(14)).toMatchObject({ autoAnswered: 0, notified: 0 });
  expect(await artifact(file.id)).toEqual(file);
  expect(await scan()).toMatchObject({ autoAnswered: 1, notified: 0 });
  expect((await state(task.id)).workflowStatus).toBe('plan_created');
  const [adoption] = await rows(task.id, adoptedCause);
  expect(JSON.parse(adoption.metadata)).toMatchObject({
    pauseTransitionId: pause.id,
    recommended: [{ questionId: 'file_split', key: 'keep' }],
    recommendedReasons: [{ questionId: 'file_split', reason: FILE_SPLIT_REASON }],
    timeoutMs: 900_000,
    cause: pause.cause,
  });
  const saved = await artifact(file.id);
  expect(saved.content).toContain('## 回答');
  expect(saved.content).toContain(FILE_SPLIT_REASON);
  expect(saved.content.split(heading)).toHaveLength(2);
  expect(saved).toMatchObject(fileDigest(saved.content));
  expect(await db.workflowFileVersion.findMany({ where: { taskId: task.id } })).toMatchObject([
    { fileType: 'question', content: file.content, sha256: file.sha256, sizeBytes: file.sizeBytes },
  ]);
  expect(await artifact(plan.id)).toEqual(plan);
  expect((await scan(17)).scanned).toBe(0);
  expect(await rows(task.id, adoptedCause)).toHaveLength(1);
  expect(await notices(task.id, 'auto_recommended')).toHaveLength(1);
  expect(redispatch).toHaveBeenCalledTimes(1);
});

test('調査段階の keep は人の回答と同じ状態・選択を記録し、後続を作らない', async () => {
  const human = await seed('research');
  const automatic = await seed('research');
  const taskCount = await db.task.count();
  const dependencies = await db.taskDependency.count();
  expect(await humanKeep(human.task.id)).toMatchObject({ toStatus: 'research_done' });
  expect((await scan()).autoAnswered).toBe(1);
  expect((await state(automatic.task.id)).workflowStatus).toBe(
    (await state(human.task.id)).workflowStatus,
  );
  for (const cause of ['task_fit_split_declined', 'question_resolved']) {
    const humanRows = await rows(human.task.id, cause);
    const autoRows = await rows(automatic.task.id, cause);
    expect(humanRows).toHaveLength(1);
    expect(autoRows).toHaveLength(1);
    expect(autoRows[0]).toMatchObject({ actor: 'system', toStatus: humanRows[0].toStatus });
    expect(humanRows[0].actor).toBe('user');
    if (cause === 'question_resolved') {
      expect(JSON.parse(humanRows[0].metadata).choice).toBe('keep');
      expect(JSON.parse(autoRows[0].metadata).choice).toBe('keep');
    }
  }
  expect(await rows(automatic.task.id, adoptedCause)).toMatchObject([{ actor: 'system' }]);
  expect(await db.task.count()).toBe(taskCount);
  expect(await db.taskDependency.count()).toBe(dependencies);
  expect(await artifact(automatic.plan.id)).toEqual(automatic.plan);
  expect(
    await db.workflowFileVersion.count({ where: { fileType: 'plan', taskId: automatic.task.id } }),
  ).toBe(0);
});

test.each(['split', 'revise'])('印がなくても %s は人の回答を待ち、通知は1回', async (key) => {
  const { task, file, pause } = await seed('plan', key);
  expect(await scan()).toMatchObject({
    autoAnswered: 0,
    notified: 1,
    held: 0,
  });
  expect(await scan(17)).toMatchObject({
    autoAnswered: 0,
    notified: 0,
    held: 0,
  });
  expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
  expect(await artifact(file.id)).toEqual(file);
  expect(await rows(task.id, adoptedCause)).toHaveLength(0);
  expect(await notices(task.id, 'auto_recommended')).toHaveLength(0);
  expect(await notices(task.id, 'file_split_human_required')).toHaveLength(1);
  const [notice] = await rows(task.id, notifiedCause);
  expect(JSON.parse(notice.metadata)).toEqual({
    pauseTransitionId: pause.id,
    reason: 'file_split_human_required',
  });
  await expect(
    applyQuestionAnswerByKind({
      taskId: task.id,
      actor: 'system',
      selections: selections('keep'),
    }),
  ).rejects.toThrow();
  expect(await humanKeep(task.id)).toMatchObject({ toStatus: 'plan_created' });
});

test('履歴保存に失敗すると状態と本文を戻し、待ち通知の後でも再採用できる', async () => {
  const { task, file, pause } = await seed();
  await db.$executeRawUnsafe(`
    CREATE TRIGGER fail_timeout_adoption BEFORE INSERT ON WorkflowTransition
    WHEN NEW.cause = 'question_auto_adopted'
    BEGIN SELECT RAISE(ABORT, 'テスト用履歴保存失敗'); END
  `);
  expect(await scan()).toMatchObject({
    autoAnswered: 0,
    notified: 1,
  });
  expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
  expect(await artifact(file.id)).toEqual(file);
  expect(await db.workflowFileVersion.count({ where: { taskId: task.id } })).toBe(0);
  expect(await rows(task.id, 'task_fit_split_declined')).toHaveLength(0);
  expect(await rows(task.id, 'question_resolved')).toHaveLength(0);
  expect(await rows(task.id, adoptedCause)).toHaveLength(0);
  expect(await notices(task.id, 'auto_recommended')).toHaveLength(0);
  expect(await notices(task.id, 'file_split_apply_failed')).toHaveLength(1);
  expect(redispatch).not.toHaveBeenCalled();
  expect(await scan(17)).toMatchObject({
    autoAnswered: 0,
    notified: 0,
  });
  const [notice] = await rows(task.id, notifiedCause);
  expect(JSON.parse(notice.metadata)).toEqual({
    pauseTransitionId: pause.id,
    reason: 'file_split_apply_failed',
  });
  await db.$executeRawUnsafe('DROP TRIGGER fail_timeout_adoption');
  expect(await scan(18)).toMatchObject({ autoAnswered: 1, notified: 0 });
  expect(await rows(task.id, adoptedCause)).toHaveLength(1);
  expect(await notices(task.id, 'auto_recommended')).toHaveLength(1);
  expect(await notices(task.id, 'file_split_apply_failed')).toHaveLength(1);
});

test('二重の見回りでも、同じ停止の待ち記録と配信は各1件', async () => {
  const { task } = await seed('plan', 'revise');
  const passes = await Promise.all([scan(), scan()]);
  expect(passes.map((p) => p.notified).sort()).toEqual([0, 1]);
  expect(await rows(task.id, notifiedCause)).toHaveLength(1);
  expect(await notices(task.id, 'file_split_human_required')).toHaveLength(1);
});

test('専用の内部引数があっても split・revise と版違いを拒否する', async () => {
  const { task, file, pause } = await seed();
  const params = {
    taskId: task.id,
    actor: 'system' as const,
    answer: '続行',
    expectedQuestion: { pauseTransitionId: pause.id, content: file.content },
    timeoutFileSplitKeep: { updatedAt: file.updatedAt, timeoutMs: 900_000, note: '' },
  };
  for (const key of ['split', 'revise']) {
    await expect(
      applyQuestionAnswerByKind({ ...params, selections: selections(key) }),
    ).rejects.toThrow();
  }
  await expect(
    applyQuestionAnswerByKind({
      ...params,
      selections: selections('keep'),
      expectedQuestion: { ...params.expectedQuestion, content: '古い質問' },
    }),
  ).rejects.toMatchObject({ code: 'question_outdated' });
  expect(await artifact(file.id)).toEqual(file);
  expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
});

test.each(['本文', '停止記録'])(
  '保存直前に%sが変わった場合は新しい質問を保持する',
  async (change) => {
    const {
      task,
      file,
      pause: { id, ...pause },
    } = await seed();
    const content = change === '本文' ? '新しい質問' : file.content;
    beforeTransaction = () =>
      change === '本文'
        ? db.workflowFile.update({
            where: { id: file.id },
            data: { content, ...fileDigest(content) },
          })
        : db.workflowTransition.create({ data: pause });
    expect((await scan()).skipped).toBe(1);
    expect((await artifact(file.id)).content).toBe(content);
    expect((await rows(task.id, pause.cause)).at(-1)?.id === id).toBe(change === '本文');
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await rows(task.id, adoptedCause)).toHaveLength(0);
    expect(await rows(task.id, notifiedCause)).toHaveLength(0);
  },
);

test('待ち記録の直前に人が回答したら、古い質問の通知を出さない', async () => {
  const { task } = await seed('plan', 'revise');
  beforeNotice = () => humanKeep(task.id);
  expect((await scan()).notified).toBe(0);
  expect((await state(task.id)).workflowStatus).toBe('plan_created');
  expect(await rows(task.id, notifiedCause)).toHaveLength(0);
  expect(await notices(task.id, 'file_split_human_required')).toHaveLength(0);
});
