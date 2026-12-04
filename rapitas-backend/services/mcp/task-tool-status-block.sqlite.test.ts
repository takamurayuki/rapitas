/**
 * task-tool-status-block.sqlite.test
 *
 * `rapitas_update_task_status` blocking on a real database with workspace scoping applied: the
 * bound workspace gets one reason row, and a task of another workspace stays untouched.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../workflow/jury-review-run.sqlite.test-helpers';
import { getOwnedModels } from '../tenancy/owned-models';
import type { BaseClientLike } from '../tenancy/workspace-extension';

const { db, dispose } = installSqliteJuryHarness();
// Loaded after the harness so it logs through the mocked logger.
const { createWorkspaceExtension } = await import('../tenancy/workspace-extension');
const scoped = db.$extends(
  createWorkspaceExtension(getOwnedModels(), db as unknown as BaseClientLike),
);
mock.module('../../config/database', () => ({
  prisma: scoped,
  ensureDatabaseConnection: async () => {},
}));

const { executeTool, MCP_WORKSPACE_ENV } = await import('./mcp-server');
const previousBinding = process.env[MCP_WORKSPACE_ENV];

afterAll(async () => {
  if (previousBinding === undefined) delete process.env[MCP_WORKSPACE_ENV];
  else process.env[MCP_WORKSPACE_ENV] = previousBinding;
  await dispose();
});

let seeded = 0;

async function seedWorkspaceTask() {
  const slug = `mcp${(seeded += 1)}`;
  const workspace = await db.workspace.create({ data: { name: slug, slug } });
  const task = await db.task.create({
    data: { title: 't', status: 'in-progress', workspaceId: workspace.id },
  });
  return { workspaceId: workspace.id, taskId: task.id };
}

const rows = (taskId: number) => db.workflowTransition.findMany({ where: { taskId } });
const block = (taskId: number) =>
  executeTool('rapitas_update_task_status', { taskId: String(taskId), status: 'blocked' });

describe('rapitas_update_task_status blocked', () => {
  test('inside the bound workspace each call leaves one reason row', async () => {
    const { workspaceId, taskId } = await seedWorkspaceTask();
    process.env[MCP_WORKSPACE_ENV] = String(workspaceId);

    const result = await block(taskId);
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toMatchObject({
      text: `Updated task #${taskId} status to: blocked`,
    });
    expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).status).toBe('blocked');
    const written = await rows(taskId);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ cause: 'manual_block_mcp', actor: 'system' });
    expect(JSON.parse(written[0].metadata!)).toMatchObject({ taskStatusTo: 'blocked' });
    expect(JSON.parse(written[0].metadata!).reason.length).toBeGreaterThan(0);

    await block(taskId);
    expect(await rows(taskId)).toHaveLength(2);
  });

  test('a task of another workspace is refused and stays untouched', async () => {
    const own = await seedWorkspaceTask();
    const other = await seedWorkspaceTask();
    process.env[MCP_WORKSPACE_ENV] = String(own.workspaceId);

    const result = await block(other.taskId);
    expect(result.isError).toBe(true);
    const task = await db.task.findUniqueOrThrow({ where: { id: other.taskId } });
    expect(task.status).toBe('in-progress');
    expect(await rows(other.taskId)).toHaveLength(0);
  });
});
