/**
 * dependency-wait-resume.sqlite.test
 *
 * Task 1785: while a task waits on a prerequisite, the same theme must still
 * select that prerequisite, and the waiting item must be claimable again once it
 * is done — CI repair state intact. Selection and reservation run for real.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  PHASE,
  SHAPES,
  addDependency,
  attempt,
  closeDb,
  db,
  head,
  itemRow,
  pg,
  queue,
  resetDb,
  setHead,
  writeRepairReceipt,
  type Fixture,
  type Shape,
} from './dependency-wait.test-support';

const { selectNextTask } = await import('../auto-run/auto-run-selection');
const { checkThemeRepairBeforeSelection, pendingRepairs, reserveNormalSelection } =
  await import('../auto-run/ci-wait/ci-repair-admission');
const { findResumeCandidate } = await import('../auto-run/ci-wait/ci-repair-resume-candidate');
const { releaseCiRepairDependencyWaits } =
  await import('../auto-run/ci-wait/ci-repair-dependency-release');
const { getGlobalAutoRunActiveCount } = await import('../auto-run/auto-run-global-active-count');
const { selectCompanionTask } = await import('../auto-run/parallel/companion-selection');

afterAll(closeDb);
beforeEach(resetDb, 30_000);

const shapeNamed = (prefix: string) => SHAPES.find((s) => s.name.startsWith(`${prefix} `))!;

/** Enter the dependency wait the way production does: claim, refusal, settle. */
async function enterWait(shape: Shape): Promise<Fixture> {
  const fixture = await shape.setup();
  await addDependency(fixture);
  expect(await attempt(shape, fixture, 2)).toBeGreaterThanOrEqual(1);
  return fixture;
}

/** The scheduler's order: repair check first, then ordinary selection and reservation. */
async function selectOnce(themeId: number): Promise<number | 'repair' | null> {
  await releaseCiRepairDependencyWaits(pg, themeId);
  if (await checkThemeRepairBeforeSelection(pg, themeId)) return 'repair';
  const result = await selectNextTask(
    pg,
    themeId,
    'priority',
    [],
    await getGlobalAutoRunActiveCount(pg),
  );
  if (!result.found) return null;
  return (await reserveNormalSelection(pg, themeId, result.taskId, false)) ? result.taskId : null;
}

/** Select the prerequisite while the wait holds, and claim its item. */
async function runPrerequisite(fixture: Fixture): Promise<number> {
  expect(await selectOnce(fixture.themeId)).toBe(fixture.prerequisiteId);
  const waiting = await queue.enqueue({
    taskId: fixture.prerequisiteId,
    themeId: fixture.themeId,
  });
  expect((await queue.dequeue())?.id).toBe(waiting.id);
  return waiting.id;
}

async function finishPrerequisite(fixture: Fixture, itemId: number): Promise<void> {
  await queue.updateStatus(itemId, 'completed');
  await db.task.update({
    where: { id: fixture.prerequisiteId },
    data: { status: 'done', workflowStatus: 'completed' },
  });
  await setHead(fixture.themeId, null);
}

describe('B1/B2 依存中は依存先を選定でき、完了後は元の項目を再開できる', () => {
  test.each(SHAPES.map((shape) => [shape.name, shape] as [string, Shape]))(
    '%s',
    async (_name, shape) => {
      const fixture = await enterWait(shape);
      const carried = (await itemRow(fixture.itemId)).result ?? '';
      const keys = ['ciRepairAdmission', 'ciRepairContinuation'].filter((k) => carried.includes(k));

      const prerequisiteItem = await runPrerequisite(fixture);
      expect(await queue.dequeue()).toBeNull();
      await finishPrerequisite(fixture, prerequisiteItem);
      // A receipt is only admissible for the task row it was written for; keep it current.
      if (carried.includes('repairResume')) await writeRepairReceipt(fixture);

      const selected = await selectOnce(fixture.themeId);
      // Task 1877: a continuation that gave its slot back is owed the next one, so ordinary
      // selection picks nothing and the claim itself takes the slot.
      if (keys.includes('ciRepairContinuation')) expect(selected).toBeNull();
      else expect(['repair', fixture.taskId]).toContain(selected!);
      expect((await queue.dequeue())?.id).toBe(fixture.itemId);
      const row = await itemRow(fixture.itemId);
      expect(row).toMatchObject({ status: 'running', retryCount: 0 });
      for (const key of keys) expect(row.result).toContain(key);
      expect(await head(fixture.themeId)).toBe(fixture.taskId);
    },
    60_000,
  );
});

test.each(['A1', 'A5'])(
  'B3 %s: 依存中は pendingRepairs が空',
  async (name) => {
    const fixture = await enterWait(shapeNamed(name));
    expect((await itemRow(fixture.itemId)).result).toContain('ciRepairAdmission');
    expect(await db.$transaction((tx) => pendingRepairs(tx as never, fixture.themeId))).toEqual([]);
  },
  60_000,
);

/** Give the prerequisite the yield mark of a task that handed its slot to the repair. */
async function yielder(fixture: Fixture, taskId: number): Promise<number> {
  await db.task.update({
    where: { id: taskId },
    data: { status: 'in-progress', workflowStatus: PHASE },
  });
  const item = await db.workflowQueueItem.create({
    data: { taskId, themeId: fixture.themeId, status: 'queued', currentPhase: PHASE },
  });
  const stored = (await itemRow(fixture.itemId)).result!;
  await db.workflowQueueItem.update({
    where: { id: item.id },
    data: {
      result: JSON.stringify({
        ciRepairYield: {
          repairItemId: fixture.itemId,
          victimItemId: item.id,
          transitionId: JSON.parse(stored).ciRepairAdmission.transitionId,
          requestedAt: new Date().toISOString(),
          state: 'parked',
          phase: PHASE,
          worktree: null,
        },
      }),
    },
  });
  return item.id;
}

const resumable = async (themeId: number) =>
  (await db.$transaction((tx) => findResumeCandidate(tx as never, themeId)))?.id ?? null;

test.each(['A1', 'A5'])(
  'B4 %s: 修正に枠を譲った側が依存先なら、再開して取得できる',
  async (name) => {
    const fixture = await enterWait(shapeNamed(name));
    const itemId = await yielder(fixture, fixture.prerequisiteId);
    await setHead(fixture.themeId, null);

    expect(await resumable(fixture.themeId)).toBe(itemId);
    expect((await queue.dequeue())?.id).toBe(itemId);
  },
  60_000,
);

test('B5 譲った側自身が依存待ちなら再開候補に現れず、完了後に現れる', async () => {
  const fixture = await enterWait(shapeNamed('A1'));
  const other = await db.task.create({
    data: { themeId: fixture.themeId, title: '譲った側', status: 'todo' },
  });
  const itemId = await yielder(fixture, other.id);
  await addDependency({ taskId: other.id, prerequisiteId: fixture.prerequisiteId });

  expect(await resumable(fixture.themeId)).toBeNull();
  await db.task.update({ where: { id: fixture.prerequisiteId }, data: { status: 'done' } });
  expect(await resumable(fixture.themeId)).toBe(itemId);
}, 60_000);

test.each(['A3', 'A4'])(
  'B6 %s: 依存待ちの項目は全体の枠を数えない',
  async (name) => {
    await enterWait(shapeNamed(name));
    expect(await getGlobalAutoRunActiveCount(pg)).toBe(0);
  },
  60_000,
);

test('依存が残る間は CI 修正の印を外さない（読み取りの失敗でも外さない）', async () => {
  const fixture = await enterWait(shapeNamed('A1'));
  const parked = (await itemRow(fixture.itemId)).result;

  await releaseCiRepairDependencyWaits(pg, fixture.themeId);
  expect((await itemRow(fixture.itemId)).result).toBe(parked);

  const broken = {
    workflowQueueItem: db.workflowQueueItem,
    taskDependency: {
      count: async () => {
        throw new Error('db down');
      },
    },
  };
  await releaseCiRepairDependencyWaits(broken as never, fixture.themeId);
  expect((await itemRow(fixture.itemId)).result).toBe(parked);
}, 60_000);

test('二重の解除と、依存の追加し直し', async () => {
  const fixture = await enterWait(shapeNamed('A1'));
  await db.task.update({ where: { id: fixture.prerequisiteId }, data: { status: 'done' } });

  await Promise.all([
    releaseCiRepairDependencyWaits(pg, fixture.themeId),
    releaseCiRepairDependencyWaits(pg, fixture.themeId),
  ]);
  const released = (await itemRow(fixture.itemId)).result!;
  expect(released.startsWith('{"parked":')).toBe(false);
  expect(released).toContain('ciRepairAdmission');

  // Reopened between the release and the claim: the unslotted item stays unclaimed.
  await db.task.update({ where: { id: fixture.prerequisiteId }, data: { status: 'todo' } });
  expect(await queue.dequeue()).toBeNull();
  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'queued', retryCount: 0 });
}, 60_000);

test('先頭タスクがある間の同伴の選定でも、依存完了後の CI 修正の印を外す', async () => {
  const fixture = await enterWait(shapeNamed('A1'));
  await db.task.update({ where: { id: fixture.prerequisiteId }, data: { status: 'done' } });
  const other = await db.task.create({
    data: { themeId: fixture.themeId, title: '先頭タスク', status: 'in-progress' },
  });
  await setHead(fixture.themeId, other.id);

  expect(await selectCompanionTask(pg, fixture.themeId, 'priority')).toMatchObject({
    reason: 'ci_repair',
  });
  expect((await itemRow(fixture.itemId)).result?.startsWith('{"parked":')).toBe(false);
}, 60_000);

/** Make every dependency read fail, as a broken table would, while `run` executes. */
async function withUnreadableDependencies(run: () => Promise<void>): Promise<void> {
  await db.$executeRawUnsafe('ALTER TABLE "TaskDependency" RENAME TO "TaskDependencyAway"');
  try {
    await run();
  } finally {
    await db.$executeRawUnsafe('ALTER TABLE "TaskDependencyAway" RENAME TO "TaskDependency"');
  }
}

test('依存が読めない回は取得も受付も再開もせず、項目を書き換えない', async () => {
  const fixture = await enterWait(shapeNamed('A5'));
  const yielding = await yielder(fixture, fixture.prerequisiteId);
  const before = [await itemRow(fixture.itemId), await itemRow(yielding)];

  await withUnreadableDependencies(async () => {
    expect(await queue.dequeue()).toBeNull();
    await expect(
      db.$transaction((tx) => pendingRepairs(tx as never, fixture.themeId)),
    ).rejects.toThrow();
    await expect(resumable(fixture.themeId)).rejects.toThrow();
  });

  expect([await itemRow(fixture.itemId), await itemRow(yielding)]).toEqual(before);
  // The next pass, with reads working again, resumes the yielder as usual.
  expect(await resumable(fixture.themeId)).toBe(yielding);
}, 60_000);
