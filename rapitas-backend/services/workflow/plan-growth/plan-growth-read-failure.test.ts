/** F3: 本物の本文読出しがDB失敗・欠落になったときの承認境界。 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASE,
  ctl,
  db,
  dispose,
  evaluatePlanGrowth,
  plan,
  resetCtl,
  seed,
  system,
} from './plan-growth-gate.test-setup';

const priorDir = process.env.RAPITAS_DATA_DIR;
const dir = mkdtempSync(join(tmpdir(), 'plan-growth-read-'));
process.env.RAPITAS_DATA_DIR = dir;
afterAll(async () => {
  if (priorDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = priorDir;
  await dispose();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(resetCtl);

for (const missing of [false, true]) {
  for (const approver of ['system', 'operator', 'ui'] as const) {
    test(`F3: ${missing ? '本文なし' : '本文DB失敗'} / ${approver}`, async () => {
      const taskId = await seed(plan(BASE));
      if (missing) await db.workflowFile.deleteMany({ where: { taskId, fileType: 'plan' } });
      else ctl.failPlanRead = true;
      expect(await evaluatePlanGrowth(taskId, { ...system, approver })).toEqual(
        approver === 'ui'
          ? { verdict: 'pass', content: null }
          : { verdict: 'hold', reason: 'unreadable' },
      );
      expect((await db.task.findUniqueOrThrow({ where: { id: taskId } })).workflowStatus).toBe(
        'plan_created',
      );
      expect(await db.taskDependency.count({ where: { dependsOnTaskId: taskId } })).toBe(0);
    });
  }
}

test('F3: 初回承認でも本文がない場合は保留する', async () => {
  const task = await db.task.create({
    data: { title: '本文なし', workflowStatus: 'plan_created' },
  });
  expect(await evaluatePlanGrowth(task.id, system)).toEqual({
    verdict: 'hold',
    reason: 'unreadable',
  });
});
