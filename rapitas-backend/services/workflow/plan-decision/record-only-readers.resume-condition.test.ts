/**
 * record-only-readers.resume-condition.test
 *
 * A description edit must not revoke an approved resume condition, while a real
 * change of the stop still does. Built WITHOUT `blocked_escalated` on purpose:
 * with one, the stop marker is that row and the exclusion would never matter.
 */
import { describe, test, expect, afterAll } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
const { buildDescriptionRecord } = await import('./description-record');
const { approveCondition, loadConditionState, loadStopMarkerId, sweepResumeConditions } =
  await import('../resume-condition/store');

afterAll(dispose);

async function add(taskId: number, cause: string) {
  return db.workflowTransition.create({
    data: { taskId, fromStatus: 'draft', toStatus: 'blocked', actor: 'system', cause },
  });
}

async function addRecord(taskId: number) {
  const record = buildDescriptionRecord({
    before: '',
    after: '## 決定事項\n- A',
    source: 'task_update',
    workspaceId: null,
  })!;
  await db.workflowTransition.create({ data: { taskId, ...record } });
}

async function approvedBlockedTask() {
  const row = await db.task.create({
    data: { title: 't', status: 'blocked', workflowStatus: 'draft' },
  });
  const task = { id: row.id, status: row.status, workflowStatus: row.workflowStatus };
  await add(task.id, 'auto_run_hang_backstop');
  const stopMarkerId = await loadStopMarkerId(db as never, task.id);
  await approveCondition(db as never, {
    task,
    questionId: `rq-${task.id}-retry_cap_exhausted-${stopMarkerId}`,
    reason: 'retry_cap_exhausted',
    spec: { kind: 'boolean', value: true },
    stopMarkerId,
    nowMs: Date.now(),
    source: 'ui',
  });
  return { task, stopMarkerId };
}

const revocations = (taskId: number) =>
  db.workflowTransition.count({ where: { taskId, cause: 'resume_condition_revoked' } });

const state = async (task: Parameters<typeof loadConditionState>[1]) =>
  (await loadConditionState(db as never, task, Date.now())).state;

describe('resume condition and description records', () => {
  test('a description edit keeps the marker and the approval', async () => {
    const { task, stopMarkerId } = await approvedBlockedTask();
    await addRecord(task.id);

    expect(await loadStopMarkerId(db as never, task.id)).toBe(stopMarkerId);
    expect(await state(task)).toBe('active');
    await sweepResumeConditions(db as never, Date.now());
    expect(await revocations(task.id)).toBe(0);
  });

  test.each(['phase_failed:implementer', 'blocked_escalated'])(
    'a real stop change (%s) still invalidates it, record or not',
    async (cause) => {
      const { task } = await approvedBlockedTask();
      await add(task.id, cause);
      await addRecord(task.id);

      expect(await state(task)).toBe('state_changed');
    },
  );
});
