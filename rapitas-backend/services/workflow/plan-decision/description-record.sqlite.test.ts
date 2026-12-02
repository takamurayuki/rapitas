/**
 * description-record.sqlite.test
 *
 * Both description paths leave exactly one record together with the new text, on
 * a real database: the nested create (next to scalar foreign keys) is accepted
 * and carries the workspace, and concurrent edits are serialized.
 */
import { describe, test, expect, mock, afterAll } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db: originalDb, dispose } = installSqliteJuryHarness();
let afterRead: (taskId: number) => Promise<void> = async () => {};
const db = originalDb.$extends({
  query: {
    task: {
      async findUnique({ args, query }) {
        const result = await query(args);
        if (args.select?.description && args.where.id !== undefined) await afterRead(args.where.id);
        return result;
      },
    },
  },
});
const config = await import('../../../config');
mock.module('../../../config', () => ({ ...config, prisma: db }));
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerReExecutionAfterAnswer: async () => 'started',
  triggerRedispatchAfterResume: async () => {},
}));

const { updateTask } = await import('../../task/task-mutations');
const { applyIntakeQuestionAnswer } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume');
const { collectOperatorDecisions } = await import('./operator-decisions');

afterAll(dispose);

let seeded = 0;

async function seed(over: Record<string, unknown> = {}) {
  const slug = `w${(seeded += 1)}`;
  const workspace = await db.workspace.create({ data: { name: slug, slug } });
  const theme = await db.theme.create({ data: { name: 't', workspaceId: workspace.id } });
  const task = await db.task.create({
    data: { title: 't', workspaceId: workspace.id, ...over },
  });
  return { taskId: task.id, workspaceId: workspace.id, themeId: theme.id };
}

const records = (taskId: number) =>
  db.workflowTransition.findMany({
    where: { taskId, cause: 'task_description_updated' },
    orderBy: { id: 'asc' },
  });

describe('updateTask', () => {
  test('a changed description leaves one record with the workspace', async () => {
    const { taskId, workspaceId, themeId } = await seed();

    await updateTask(db as never, taskId, { description: '## 決定事項\n- A', themeId });

    const rows = await records(taskId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workspaceId, actor: 'system' });
    expect(JSON.parse(rows[0].metadata!).source).toBe('task_update');
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task.description).toBe('## 決定事項\n- A');
  });

  test('a resent value, or an update without the description, leaves none', async () => {
    const { taskId } = await seed({ description: 'same' });

    await updateTask(db as never, taskId, { description: 'same' });
    await updateTask(db as never, taskId, { title: 'renamed' });

    expect(await records(taskId)).toHaveLength(0);
  });

  test('a description change sent with a block leaves one record and one hold row', async () => {
    const { taskId, themeId } = await seed({ status: 'in-progress' });

    await updateTask(db as never, taskId, { description: '説明', themeId, status: 'blocked' });

    expect(await records(taskId)).toHaveLength(1);
    const holds = await db.workflowTransition.findMany({
      where: { taskId, cause: 'manual_block_task_update' },
    });
    expect(holds).toHaveLength(1);
    expect(await db.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({
      status: 'blocked',
      description: '説明',
      themeId,
    });
  });

  test('concurrent edits are serialized, so each records only what it added', async () => {
    const { taskId } = await seed();
    const first = '## 決定事項\n- A';
    const second = `${first}\n\n## 仕様補足（ユーザー選択）\nB`;

    await Promise.all([
      updateTask(db as never, taskId, { description: first }),
      updateTask(db as never, taskId, { description: second }),
    ]);

    const added = (await records(taskId)).map((r) =>
      (JSON.parse(r.metadata!).added as { kind: string }[]).map((a) => a.kind),
    );
    expect(added).toEqual([['decision'], ['intake_answer']]);
  });
});

describe('intake answer', () => {
  test.each(['update', 'intake'] as const)(
    '%s の読取中に他経路が来ても説明と記録を直列化する',
    async (first) => {
      const { taskId, workspaceId } = await seed({ workflowStatus: 'awaiting_question' });
      const decision = '## 決定事項\n- A';
      const answer = '画面も直す';
      const answerSection = `## 仕様補足（ユーザー選択）\n${answer}`;
      let entered!: () => void;
      let release!: () => void;
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      afterRead = async (readTaskId) => {
        if (readTaskId === taskId && ++reads === 1) {
          entered();
          await released;
        }
      };
      const update = () =>
        updateTask(db as never, taskId, {
          description: first === 'update' ? decision : `${answerSection}\n\n${decision}`,
        });
      const intake = () =>
        applyIntakeQuestionAnswer({
          taskId,
          answer,
          actor: 'user',
          sourceLabel: 'ユーザー選択',
        });
      const leading = first === 'update' ? update() : intake();
      let trailing: Promise<unknown> | undefined;
      try {
        await reading;
        trailing = first === 'update' ? intake() : update();
        await Bun.sleep(20);
        expect(reads).toBe(1);
      } finally {
        release();
        await Promise.all([leading, trailing]);
        afterRead = async () => {};
      }
      const saved = await records(taskId);
      const sources =
        first === 'update' ? ['task_update', 'intake_answer'] : ['intake_answer', 'task_update'];
      const kinds =
        first === 'update' ? ['decision', 'intake_answer'] : ['intake_answer', 'decision'];
      expect(saved).toHaveLength(2);
      expect(saved.every((row) => row.workspaceId === workspaceId)).toBe(true);
      expect(saved.map((row) => JSON.parse(row.metadata!).source)).toEqual(sources);
      expect(
        saved.map((row) =>
          JSON.parse(row.metadata!).added.map((section: { kind: string }) => section.kind),
        ),
      ).toEqual(kinds.map((kind) => [kind]));
      expect((await collectOperatorDecisions(taskId)).map((entry) => entry.text)).toEqual(
        first === 'update' ? ['- A', answer] : [answer, '- A'],
      );
      const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
      expect(task.description).toContain(decision);
      expect(task.description).toContain(answerSection);
    },
  );

  test('is recorded and ordered after a decision written before it', async () => {
    const { taskId } = await seed({ workflowStatus: 'awaiting_question' });
    await updateTask(db as never, taskId, { description: '## 決定事項\n- A' });

    await applyIntakeQuestionAnswer({
      taskId,
      answer: '画面も直す',
      actor: 'user',
      sourceLabel: 'ユーザー選択',
    });

    const rows = await records(taskId);
    expect(rows.map((r) => JSON.parse(r.metadata!).source)).toEqual([
      'task_update',
      'intake_answer',
    ]);
    expect((await collectOperatorDecisions(taskId)).map((d) => d.text)).toEqual([
      '- A',
      '画面も直す',
    ]);
  });
});
