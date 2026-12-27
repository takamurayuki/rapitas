/** 調査と計画の質問で、分割と見直しの選択を実 SQLite に適用する。 */
import { expect, test } from 'bun:test';
import {
  adoptedCause,
  artifact,
  db,
  fileDigest,
  notices,
  notifiedCause,
  onBeforeTransaction,
  rows,
  scan,
  seedGeneratedSplit,
  selections,
  state,
} from './workflow-reconciler-question-auto-answer-file-split.fixtures';

const { applyQuestionAnswerByKind } =
  await import('../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const children = (taskId: number) =>
  db.task.findMany({ where: { description: { contains: `分割元: #${taskId} /` } } });
const human = (taskId: number, choice: string) =>
  applyQuestionAnswerByKind({
    taskId,
    actor: 'user',
    answer: '提案どおり進めます。',
    selections: selections(choice),
  });

test.each(['research', 'plan'] as const)(
  '%s の推奨 split は人と同じ後続・依存・状態を確定する',
  async (stage) => {
    const automatic = await seedGeneratedSplit(stage, 'split');
    const manual = await seedGeneratedSplit(stage, 'split');
    expect((await human(manual.task.id, 'split')).toStatus).toBe('research_done');
    expect(await scan(14)).toMatchObject({ autoAnswered: 0 });
    expect(await scan()).toMatchObject({ autoAnswered: 1 });
    for (const { task, plan, parts } of [automatic, manual]) {
      const stored = await state(task.id);
      const followUps = await children(task.id);
      expect(stored.workflowStatus).toBe('research_done');
      expect(JSON.parse(stored.acceptanceCriteria!)).toContain(parts[0].acceptanceCriteria[0]);
      expect(JSON.parse(stored.acceptanceCriteria!)).not.toContain(parts[1].acceptanceCriteria[0]);
      expect(followUps).toMatchObject([{ title: parts[1].title, autoRunExcluded: false }]);
      // Task 1661: the part's scope is its goal, so intake derives nothing from the parent text.
      expect(followUps[0].goals).toContain(parts[1].scope);
      expect(
        await db.taskDependency.findMany({ where: { taskId: followUps[0].id } }),
      ).toMatchObject([{ dependsOnTaskId: task.id }]);
      const [resolved] = await rows(task.id, 'question_resolved');
      expect(JSON.parse(resolved.metadata)).toMatchObject({ choice: 'split' });
      if (task.id === automatic.task.id || stage === 'research') {
        expect(JSON.parse(resolved.metadata).followUpTaskIds).toEqual([followUps[0].id]);
      }
      if (plan) {
        expect(await db.workflowFile.findUnique({ where: { id: plan.id } })).toBeNull();
        expect(
          await db.workflowFileVersion.count({ where: { taskId: task.id, fileType: 'plan' } }),
        ).toBe(1);
      }
    }
    expect(await rows(automatic.task.id, adoptedCause)).toHaveLength(1);
    expect(await notices(automatic.task.id, 'auto_recommended')).toHaveLength(1);
    expect(await rows(automatic.task.id, 'task_fit_split_declined')).toHaveLength(0);
  },
);

test.each(['research', 'plan'] as const)(
  '%s の推奨 revise は範囲の見直しを記録する',
  async (stage) => {
    const { task, file } = await seedGeneratedSplit(stage, 'revise');
    expect(file.content).toContain('"planImpact": "approach"');
    expect(file.content).toContain('"recommended": "revise"');
    expect(await scan()).toMatchObject({ autoAnswered: 1 });
    const stored = await state(task.id);
    expect(stored.workflowStatus).toBe('research_done');
    expect(await children(task.id)).toHaveLength(0);
    const [resolved] = await rows(task.id, 'question_resolved');
    expect(JSON.parse(resolved.metadata)).toMatchObject({ choice: 'revise' });
    expect(await rows(task.id, adoptedCause)).toHaveLength(1);
    if (stage === 'plan') {
      expect(await rows(task.id, 'plan_revision_requested')).toMatchObject([{ actor: 'system' }]);
    } else {
      expect(stored.description).toContain('範囲と分け方の見直し');
    }
  },
);

test.each([
  ['依存', 'CREATE TRIGGER timeout_split_failure BEFORE INSERT ON TaskDependency'],
  [
    '計画の退避',
    "CREATE TRIGGER timeout_split_failure BEFORE INSERT ON WorkflowFileVersion WHEN NEW.fileType = 'plan'",
  ],
  [
    '採用履歴',
    "CREATE TRIGGER timeout_split_failure BEFORE INSERT ON WorkflowTransition WHEN NEW.cause = 'question_auto_adopted'",
  ],
])('%sの保存が失敗すると取り消し、待ち通知の後で再試行する', async (_label, trigger) => {
  const { task, file, plan } = await seedGeneratedSplit('plan', 'split');
  const taskCount = await db.task.count();
  const dependencyCount = await db.taskDependency.count();
  await db.$executeRawUnsafe(`${trigger} BEGIN SELECT RAISE(ABORT, '保存失敗'); END`);
  try {
    expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 1 });
    expect(await scan(17)).toMatchObject({ autoAnswered: 0, notified: 0 });
    expect((await state(task.id)).workflowStatus).toBe('awaiting_question');
    expect(await artifact(file.id)).toEqual(file);
    expect(await artifact(plan!.id)).toEqual(plan);
    expect(await db.task.count()).toBe(taskCount);
    expect(await db.taskDependency.count()).toBe(dependencyCount);
    expect(await rows(task.id, 'question_resolved')).toHaveLength(0);
    expect(await rows(task.id, adoptedCause)).toHaveLength(0);
    expect(await rows(task.id, notifiedCause)).toHaveLength(1);
    expect(await notices(task.id, 'file_split_apply_failed')).toHaveLength(1);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER timeout_split_failure');
  }
  expect(await scan(18)).toMatchObject({ autoAnswered: 1, notified: 0 });
  expect(await children(task.id)).toHaveLength(1);
});

test('計画が差し替わると古い計画を退避しない', async () => {
  const { task, plan, file } = await seedGeneratedSplit('plan', 'split');
  const content = '# 新しい計画';
  onBeforeTransaction(() =>
    db.workflowFile.update({ where: { id: plan!.id }, data: { content, ...fileDigest(content) } }),
  );
  expect(await scan()).toMatchObject({ autoAnswered: 0, notified: 0 });
  expect(await artifact(file.id)).toEqual(file);
  expect((await artifact(plan!.id)).content).toBe(content);
  expect(await rows(task.id, adoptedCause)).toHaveLength(0);
});

test('二重の見回りでも分割は一度だけ確定する', async () => {
  const { task } = await seedGeneratedSplit('research', 'split');
  const passes = await Promise.all([scan(), scan()]);
  expect(passes.map((p) => p.autoAnswered).sort()).toEqual([0, 1]);
  expect(await children(task.id)).toHaveLength(1);
  expect(await rows(task.id, adoptedCause)).toHaveLength(1);
});

test('人の分割回答が先に処理された場合は後続と採用記録を重複させない', async () => {
  const { task } = await seedGeneratedSplit('research', 'split');
  const [answered, pass] = await Promise.all([human(task.id, 'split'), scan()]);
  expect(answered.toStatus).toBe('research_done');
  expect(pass.autoAnswered).toBe(0);
  expect(await children(task.id)).toHaveLength(1);
  expect(await rows(task.id, 'question_resolved')).toHaveLength(1);
  expect(await rows(task.id, adoptedCause)).toHaveLength(0);
});

test.each([false, true])('分割後続への除外継承は手動の除外に限る（質問保留 %s）', async (held) => {
  const { task, file, pause } = await seedGeneratedSplit('research', 'split');
  await db.task.update({ where: { id: task.id }, data: { autoRunExcluded: true } });
  if (held)
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        actor: 'system',
        fromStatus: 'awaiting_question',
        toStatus: 'question_timeout',
        cause: 'question_held_no_recommendation',
        metadata: JSON.stringify({ pauseTransitionId: pause.id }),
      },
    });
  await applyQuestionAnswerByKind({
    taskId: task.id,
    actor: 'system',
    answer: '推奨案を採用しました。',
    selections: selections('split'),
    expectedQuestion: { pauseTransitionId: pause.id, content: file.content },
    timeoutDedicatedAnswer: { updatedAt: file.updatedAt, timeoutMs: 900_000, note: '' },
  });
  // NOTE: A person's exclusion is no longer copied onto the part; the part waits for the task
  // instead (2324). This part already declares that wait, so it is there either way; the wait
  // added for an undeclared part is covered in task-fit-split.test.ts.
  const [child] = await children(task.id);
  expect(child).toMatchObject({ autoRunExcluded: false });
  const waits = await db.taskDependency.count({
    where: { taskId: child.id, dependsOnTaskId: task.id },
  });
  expect(waits).toBe(1);
});
