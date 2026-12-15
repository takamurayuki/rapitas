/**
 * plan-growth-kept.test
 *
 * Records and reads kept growths on a real SQLite database (task 1899): the
 * added files land in the transition metadata, one record per sha256.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { db, dispose } from './plan-growth-gate.test-setup';

const { PLAN_GROWTH_KEPT_CAUSE, readKeptGrowths, recordGrowthKept } =
  await import('./plan-growth-kept');

afterAll(dispose);

const newTask = async () => (await db.task.create({ data: { title: 't' } })).id;
const entry = (sha256: string) => ({
  sha256,
  addedFiles: ['a.ts', 'b.ts'],
  baselineFiles: ['c.ts'],
});

describe('plan-growth-kept', () => {
  test('reads nothing for a task without records', async () => {
    expect(await readKeptGrowths(await newTask())).toEqual([]);
  });

  test('records the added files in the transition metadata with a running index', async () => {
    const taskId = await newTask();
    expect(await recordGrowthKept(taskId, entry('s1'))).toBe(true);
    expect(await recordGrowthKept(taskId, entry('s2'))).toBe(true);
    const rows = await db.workflowTransition.findMany({
      where: { taskId, cause: PLAN_GROWTH_KEPT_CAUSE },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r) => [r.fromStatus, r.toStatus])).toEqual([
      ['plan_created', 'plan_created'],
      ['plan_created', 'plan_created'],
    ]);
    expect(JSON.parse(rows[1].metadata ?? '{}')).toMatchObject({
      sha256: 's2',
      addedFiles: ['a.ts', 'b.ts'],
      keptIndex: 2,
    });
  });

  test('does not write or count the same sha256 twice', async () => {
    const taskId = await newTask();
    await recordGrowthKept(taskId, entry('s1'));
    expect(await recordGrowthKept(taskId, entry('s1'))).toBe(false);
    expect(await readKeptGrowths(taskId)).toHaveLength(1);
  });

  test('ignores a row with unreadable metadata', async () => {
    const taskId = await newTask();
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'plan_created',
        actor: 'system',
        cause: PLAN_GROWTH_KEPT_CAUSE,
        metadata: '{broken',
      },
    });
    expect(await readKeptGrowths(taskId)).toEqual([]);
  });
});
