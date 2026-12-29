/**
 * tasks.milestone-confirm-notice.test
 *
 * From the production entries of a completion (PATCH /tasks/:id status=done,
 * and completeWithRecord) to the milestone confirmation notice, on a
 * throwaway SQLite database. Only the AI-calling modules are replaced.
 *
 * The PATCH path is the real one: task-mutation-routes.ts → writeTaskStatusUpdate
 * → onTaskCompleted → the notice, stored by the real createNotification.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../../../services/workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async () => ({ content: '{}', tokensUsed: 0 }),
  getDefaultProvider: async () => 'openai',
  getDefaultModel: () => 'stub',
  isAnyApiKeyConfigured: async () => false,
  getApiKeyForProvider: async () => null,
  getAuxAiMode: () => 'off',
}));
mock.module('../../../services/memory/task-knowledge-extractor', () => ({
  extractKnowledgeFromTask: async () => [],
  reflectOnFailure: async () => [],
  findRelatedKnowledge: async () => [],
  searchCrossProjectKnowledge: async () => [],
}));

const { Elysia } = await import('elysia');
const { errorHandler } = await import('../../../middleware/error-handler');
const { taskMutationRoutes } = await import('../../../routes/tasks/core/task-mutation-routes');
const { completeWithRecord } =
  await import('../../../services/notes/deliverables/deliverable-completion');
const { notifyReadyMilestones } = await import('../../../services/goals/milestone-confirm-notice');

afterAll(dispose);

// The same prefix routes/tasks/tasks.ts mounts this module under.
const app = new Elysia({ prefix: '/tasks' }).use(errorHandler).use(taskMutationRoutes);
const TYPE = 'milestone_confirm_requested';

async function seedMilestone() {
  const project = await db.project.create({ data: { name: 'ゴール' } });
  const milestone = await db.milestone.create({ data: { name: '節目', projectId: project.id } });
  const task = await db.task.create({
    data: { title: '最後の作業', status: 'todo', milestoneId: milestone.id },
  });
  return { project, milestone, task };
}

/** The notice is written in the background; wait for it up to two seconds. */
async function noticesFor(milestoneId: number) {
  const where = { type: TYPE, metadata: JSON.stringify({ milestoneId }) };
  for (let i = 0; i < 100; i++) {
    const rows = await db.notification.findMany({ where });
    if (rows.length > 0) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}

describe('milestone confirm notice from the completion entries', () => {
  test('PATCH done on the last open task creates one confirm notice', async () => {
    const { project, milestone, task } = await seedMilestone();
    const res = await app.handle(
      new Request(`http://localhost/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'done' }),
      }),
    );
    expect(res.status).toBe(200);

    const rows = await noticesFor(milestone.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.link).toBe(`/goals/detail?id=${project.id}`);

    // The stored metadata must match the duplicate check on a real database.
    await notifyReadyMilestones();
    expect(await db.notification.count({ where: { type: TYPE, link: rows[0]!.link } })).toBe(1);
    // Only the person marks a milestone reached.
    const after = await db.milestone.findFirstOrThrow({ where: { id: milestone.id } });
    expect(after.status).toBe('open');
  });

  test('an automatic completion creates the confirm notice', async () => {
    const { milestone, task } = await seedMilestone();
    const written = await completeWithRecord(db as never, task.id, 'ci_merge', (tx, at) =>
      tx.task.updateMany({ where: { id: task.id }, data: { status: 'done', updatedAt: at } }),
    );
    expect(written).toBe(true);
    expect(await noticesFor(milestone.id)).toHaveLength(1);
  });
});
