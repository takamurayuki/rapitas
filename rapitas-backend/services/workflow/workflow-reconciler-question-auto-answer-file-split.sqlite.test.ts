/**
 * ファイル件数の質問への時間切れ回答を、実際の回答経路と一時 SQLite で確認する。
 */
import { expect, test } from 'bun:test';
import {
  db,
  redispatch,
  scan,
  seed,
  heading,
  adoptedCause,
  notifiedCause,
  state,
  artifact,
  rows,
  notices,
  selections,
  FILE_SPLIT_REASON,
  fileDigest,
  onBeforeTransaction,
  onBeforeNotice,
} from './workflow-reconciler-question-auto-answer-file-split.fixtures';

const { applyQuestionAnswerByKind } =
  await import('../../routes/workflow/handlers/workflow-handlers-resume-dispatch');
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

test.each(['split', 'revise'])('停止情報が不正な %s は人の回答を待ち、通知は1回', async (key) => {
  const { task, file, pause } = await seed('plan', key);
  await db.workflowTransition.update({
    where: { id: pause.id },
    data: { fromStatus: 'research_done' },
  });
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
  const { task } = await seed('plan', 'split');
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
    timeoutDedicatedAnswer: { updatedAt: file.updatedAt, timeoutMs: 900_000, note: '' },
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
    onBeforeTransaction(() =>
      change === '本文'
        ? db.workflowFile.update({
            where: { id: file.id },
            data: { content, ...fileDigest(content) },
          })
        : db.workflowTransition.create({ data: pause }),
    );
    expect((await scan()).skipped).toBe(1);
    expect((await artifact(file.id)).content).toBe(content);
    expect((await rows(task.id, pause.cause)).at(-1)?.id === id).toBe(change === '本文');
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await rows(task.id, adoptedCause)).toHaveLength(0);
    expect(await rows(task.id, notifiedCause)).toHaveLength(0);
  },
);

test('待ち記録の直前に人が回答したら、古い質問の通知を出さない', async () => {
  const { task } = await seed('plan', 'split');
  onBeforeNotice(() => humanKeep(task.id));
  expect((await scan()).notified).toBe(0);
  expect((await state(task.id)).workflowStatus).toBe('plan_created');
  expect(await rows(task.id, notifiedCause)).toHaveLength(0);
  expect(await notices(task.id, 'file_split_human_required')).toHaveLength(0);
});
