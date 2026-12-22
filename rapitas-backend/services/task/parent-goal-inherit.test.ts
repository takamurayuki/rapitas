/**
 * parent-goal-inherit.test
 *
 * Task 2223 on a real SQLite database: a child created from a parent through
 * createTask, createSubtasksInTransaction, the analyze auto-approval and the
 * template apply route carries the parent's goal (projectId) and milestone.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import { installSqliteJuryHarness } from '../workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
// NOTE: createSubtask asks db-provider for the case mode; SQLite has no `mode`.
const previousProvider = process.env.RAPITAS_DB_PROVIDER;
process.env.RAPITAS_DB_PROVIDER = 'sqlite';

const realAiClient = { ...(await import('../../utils/ai-client')) };
mock.module('../../utils/ai-client', () => ({
  ...realAiClient,
  getDefaultProvider: async () => 'claude',
  getApiKeyForProvider: async () => 'test-key',
}));
const realClaudeAgent = { ...(await import('../claude-agent')) };
let suggested = 0;
mock.module('../claude-agent', () => ({
  ...realClaudeAgent,
  analyzeTask: async () => ({
    result: {
      summary: 's',
      suggestedSubtasks: [{ title: `解析の子 ${++suggested}`, description: 'd', priority: 'low' }],
    },
    tokensUsed: 1,
  }),
}));
mock.module('../core/orchestrator-instance', () => ({ orchestrator: {} }));

const { createTask } = await import('./task-mutations');
const { bulkApproveRoutes } = await import('../../routes/agents/approvals/bulk-approve-handler');
const { developerModeAnalyzeRoute } =
  await import('../../routes/system/developer-mode/analyze-route');
const { templatesRoutes } = await import('../../routes/organization/templates');

afterAll(async () => {
  if (previousProvider === undefined) delete process.env.RAPITAS_DB_PROVIDER;
  else process.env.RAPITAS_DB_PROVIDER = previousProvider;
  await dispose();
});

type Link = { projectId?: number; milestoneId?: number };

async function seedGoal() {
  const project = await db.project.create({ data: { name: `goal-${Math.random()}` } });
  const milestone = await db.milestone.create({
    data: { name: 'milestone', projectId: project.id },
  });
  return { projectId: project.id, milestoneId: milestone.id };
}

const seedParent = (link: Link) => db.task.create({ data: { title: '親', ...link } });

const childrenOf = (parentId: number) =>
  db.task.findMany({ where: { parentId }, select: { projectId: true, milestoneId: true } });

async function createChild(parentId: number, requested: Link = {}) {
  const client = db as unknown as Parameters<typeof createTask>[0];
  await createTask(client, { parentId, title: `子 ${Math.random()}`, ...requested });
  return childrenOf(parentId);
}

describe('createTask with parentId', () => {
  test('createTask with parentId inherits goal and milestone', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    expect(await createChild(parent.id)).toEqual([link]);
  });

  test('a parent without a goal files the child as before', async () => {
    const parent = await seedParent({});
    expect(await createChild(parent.id)).toEqual([{ projectId: null, milestoneId: null }]);
  });

  test('only the column the parent has is copied', async () => {
    const { projectId } = await seedGoal();
    const parent = await seedParent({ projectId });
    expect(await createChild(parent.id)).toEqual([{ projectId, milestoneId: null }]);
  });

  test('a requested projectId keeps the parent milestone off', async () => {
    const parent = await seedParent(await seedGoal());
    const { projectId } = await seedGoal();
    expect(await createChild(parent.id, { projectId })).toEqual([{ projectId, milestoneId: null }]);
  });

  test('a requested milestoneId keeps the parent goal off', async () => {
    const parent = await seedParent(await seedGoal());
    const { milestoneId } = await seedGoal();
    expect(await createChild(parent.id, { milestoneId })).toEqual([
      { projectId: null, milestoneId },
    ]);
  });

  test('a zero request falls back to the parent', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    expect(await createChild(parent.id, { projectId: 0 })).toEqual([link]);
  });
});

describe('approval', () => {
  test('createSubtasksInTransaction children inherit goal and milestone', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    const config = await db.developerModeConfig.create({ data: { taskId: parent.id } });
    const approval = await db.approvalRequest.create({
      data: {
        configId: config.id,
        requestType: 'subtask_creation',
        title: 't',
        proposedChanges: JSON.stringify({
          subtasks: [
            { title: '承認の子1', description: 'd', priority: 'low' },
            { title: '承認の子2', description: 'd', priority: 'low' },
          ],
        }),
      },
    });
    const app = new Elysia().use(bulkApproveRoutes);
    const res = await app.handle(
      new Request('http://localhost/bulk-approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [approval.id] }),
      }),
    );
    expect(await res.json()).toEqual({
      results: [{ id: approval.id, success: true, createdCount: 2 }],
    });
    expect(await childrenOf(parent.id)).toEqual([link, link]);
  });
});

describe('analyze route', () => {
  test('analyze auto-approve children inherit goal and milestone', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    await db.developerModeConfig.create({
      data: { taskId: parent.id, isEnabled: true, autoApprove: true },
    });
    const app = new Elysia().use(developerModeAnalyzeRoute);
    const res = await app.handle(
      new Request(`http://localhost/developer-mode/analyze/${parent.id}`, { method: 'POST' }),
    );
    expect(res.status).toBe(200);
    expect(await childrenOf(parent.id)).toEqual([link]);
  });
});

describe('template apply', () => {
  test('template apply subtasks inherit goal and milestone', async () => {
    const link = await seedGoal();
    const template = await db.taskTemplate.create({
      data: {
        name: 't',
        category: 'c',
        templateData: JSON.stringify({ title: '親', subtasks: [{ title: '雛形の子' }] }),
      },
    });
    const app = new Elysia().use(templatesRoutes);
    const res = await app.handle(
      new Request(`http://localhost/templates/${template.id}/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(link),
      }),
    );
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: number };
    expect(await childrenOf(created.id)).toEqual([link]);
  });
});
