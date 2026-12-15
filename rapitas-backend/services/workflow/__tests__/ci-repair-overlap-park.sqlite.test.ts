/**
 * ci-repair-overlap-park.sqlite.test
 *
 * Task 1877: a CI repair held for overlapping another task must give its theme
 * slot back, and take one again — ahead of new tasks — once the wait ends.
 * Before the fix the repair stayed a companion and selection answered
 * `ci_repair` for over an hour (tasks 1799 / 1866, 2026-12-08).
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { PHASE, closeDb, db, itemRow, pg, queue, resetDb } from './dependency-wait.test-support';
import {
  finishPeer,
  holdClaimed,
  members,
  overlapHold,
  recheckHold,
  seedRepair,
  storedResult,
  type OverlapFixture,
} from './ci-repair-overlap.test-support';

const { selectCompanionTask } = await import('../auto-run/parallel/companion-selection');
const { reserveNormalSelection, pendingRepairs, checkThemeRepairBeforeSelection } =
  await import('../auto-run/ci-wait/ci-repair-admission');
const { findResumeCandidate } = await import('../auto-run/ci-wait/ci-repair-resume-candidate');
const { releaseCiRepairDependencyWaits } =
  await import('../auto-run/ci-wait/ci-repair-dependency-release');
const { selectNextTask } = await import('../auto-run/auto-run-selection');
const { getGlobalAutoRunActiveCount } = await import('../auto-run/auto-run-global-active-count');

afterAll(closeDb);
beforeEach(async () => {
  await resetDb();
  await db.gitHubPullRequest.deleteMany();
}, 30_000);

const resumable = async (themeId: number) =>
  (await db.$transaction((tx) => findResumeCandidate(tx as never, themeId)))?.id ?? null;

const pending = (themeId: number) => db.$transaction((tx) => pendingRepairs(tx as never, themeId));

async function openPr(taskId: number, prNumber: number): Promise<void> {
  const integration =
    (await db.gitHubIntegration.findFirst()) ??
    (await db.gitHubIntegration.create({
      data: { repositoryUrl: 'https://github.com/o/r', repositoryName: 'r', ownerName: 'o' },
    }));
  await db.gitHubPullRequest.create({
    data: {
      integrationId: integration.id,
      prNumber,
      title: 'overlap',
      state: 'open',
      headBranch: 'feature/x',
      baseBranch: 'develop',
      authorLogin: 'o',
      url: 'https://github.com/o/r/pull/1',
      linkedTaskId: taskId,
      lastSyncedAt: new Date(),
    },
  });
}

/** Companion selection while the head runs, as the scheduler tick does it. */
const companion = (fixture: OverlapFixture) => selectCompanionTask(pg, fixture.themeId, 'priority');

test('1799と1866の並びで別のタスクを選ぶ', async () => {
  const fixture = await seedRepair();
  await holdClaimed(fixture, recheckHold(fixture.peerId));

  expect(await members(fixture.themeId)).toEqual([fixture.peerId]);
  expect(await storedResult(fixture.itemId)).toStartWith('{"parked":');
  expect(await storedResult(fixture.itemId)).toContain('ciRepairAdmission');
  expect(await pending(fixture.themeId)).toEqual([]);
  expect(await companion(fixture)).toMatchObject({
    selected: fixture.prerequisiteId,
  });
}, 60_000);

test('未マージPRとの重なりでも枠を返す', async () => {
  const fixture = await seedRepair();
  await openPr(fixture.peerId, 900);
  await holdClaimed(fixture, overlapHold(900));

  expect(await members(fixture.themeId)).toEqual([fixture.peerId]);
  expect(JSON.parse(await storedResult(fixture.itemId))).toMatchObject({
    parked: { kind: 'overlap', peerPrNumbers: [900] },
    ciRepairAdmission: { state: 'active' },
  });
  expect(await pending(fixture.themeId)).toEqual([]);
}, 60_000);

test('継続の項目も枠を返す', async () => {
  const fixture = await seedRepair();
  await db.workflowQueueItem.update({
    where: { id: fixture.itemId },
    data: {
      priority: 50,
      result: JSON.stringify({ ciRepairContinuation: { phase: PHASE, transitionId: 1 } }),
    },
  });
  await db.task.update({ where: { id: fixture.taskId }, data: { workflowStatus: PHASE } });
  await holdClaimed(fixture, recheckHold(fixture.peerId));

  expect(await members(fixture.themeId)).toEqual([fixture.peerId]);
  expect(JSON.parse(await storedResult(fixture.itemId))).toMatchObject({
    parked: { kind: 'recheck' },
    ciRepairContinuation: { transitionId: 1, slotReturned: true },
  });
}, 60_000);

/** A task that handed its slot to a repair and was claimed back (`resuming`). */
async function seedYielder(fixture: OverlapFixture): Promise<number> {
  const task = await db.task.create({
    data: {
      themeId: fixture.themeId,
      title: '枠を譲った側',
      status: 'in-progress',
      workflowStatus: PHASE,
    },
  });
  const item = await db.workflowQueueItem.create({
    data: { taskId: task.id, themeId: fixture.themeId, status: 'queued', currentPhase: PHASE },
  });
  await db.workflowQueueItem.update({
    where: { id: item.id },
    data: {
      result: JSON.stringify({
        ciRepairYield: {
          repairItemId: fixture.itemId,
          victimItemId: item.id,
          transitionId: 1,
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

test('譲りの項目も枠を返す', async () => {
  const fixture = await seedRepair();
  await db.workflowQueueItem.update({
    where: { id: fixture.itemId },
    data: { status: 'completed', completedAt: new Date() },
  });
  const yielder = await seedYielder(fixture);
  const item = await queue.dequeue();
  expect(item?.id).toBe(yielder);
  const { runClaimed } = await import('./dependency-wait.test-support');
  await runClaimed({ ...fixture, itemId: yielder, taskId: item!.taskId }, item!, async () =>
    recheckHold(fixture.peerId),
  );

  expect(await members(fixture.themeId)).toEqual([fixture.peerId]);
  expect(JSON.parse(await storedResult(yielder))).toMatchObject({
    parked: { kind: 'recheck' },
    ciRepairYield: { victimItemId: yielder },
  });
}, 60_000);

test('park 中の修正は譲り手を待たせない', async () => {
  const fixture = await seedRepair();
  await holdClaimed(fixture, recheckHold(fixture.peerId));
  const yielder = await seedYielder(fixture);
  const stored = JSON.parse(await storedResult(yielder));
  stored.ciRepairYield.transitionId = JSON.parse(
    await storedResult(fixture.itemId),
  ).ciRepairAdmission.transitionId;
  await db.workflowQueueItem.update({
    where: { id: yielder },
    data: { result: JSON.stringify(stored) },
  });

  expect(await resumable(fixture.themeId)).toBe(yielder);
  expect((await queue.dequeue())?.id).toBe(yielder);
}, 60_000);

test('相手の終了で解除し修正が先に取得する', async () => {
  const fixture = await seedRepair();
  await holdClaimed(fixture, recheckHold(fixture.peerId));

  // The head still runs: the wait holds.
  await releaseCiRepairDependencyWaits(pg, fixture.themeId);
  expect(await storedResult(fixture.itemId)).toStartWith('{"parked":');

  await finishPeer(fixture);
  await releaseCiRepairDependencyWaits(pg, fixture.themeId);
  expect(await storedResult(fixture.itemId)).not.toStartWith('{"parked":');
  expect(await checkThemeRepairBeforeSelection(pg, fixture.themeId)).toBe(true);
  expect(await reserveNormalSelection(pg, fixture.themeId, fixture.prerequisiteId, false)).toBe(
    false,
  );
  expect((await queue.dequeue())?.id).toBe(fixture.itemId);
  expect(await members(fixture.themeId)).toEqual([fixture.taskId]);
}, 60_000);

test('満枠なら解除した継続が新しいタスクより先に並ぶ', async () => {
  const fixture = await seedRepair();
  await db.workflowQueueItem.update({
    where: { id: fixture.itemId },
    data: {
      priority: 50,
      result: JSON.stringify({ ciRepairContinuation: { phase: PHASE, transitionId: 1 } }),
    },
  });
  await db.task.update({ where: { id: fixture.taskId }, data: { workflowStatus: PHASE } });
  await holdClaimed(fixture, recheckHold(fixture.peerId));
  await finishPeer(fixture);
  // Both slots are taken by other work when the wait ends.
  const others = [];
  for (const title of ['埋める1', '埋める2']) {
    others.push(
      await db.task.create({
        data: { themeId: fixture.themeId, title, status: 'in-progress' },
      }),
    );
  }
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: {
      currentTaskId: others[0]!.id,
      companionTasksJson: JSON.stringify([{ taskId: others[1]!.id, since: 1 }]),
    },
  });
  await releaseCiRepairDependencyWaits(pg, fixture.themeId);

  expect(await resumable(fixture.themeId)).toBe(fixture.itemId);
  // One slot frees: only the continuation may take it.
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: { companionTasksJson: null },
  });
  expect(await reserveNormalSelection(pg, fixture.themeId, fixture.prerequisiteId, true)).toBe(
    false,
  );
  expect((await queue.dequeue())?.id).toBe(fixture.itemId);
}, 60_000);

test('境界待ちの修正は新しいタスクより先に枠を取る', async () => {
  const fixture = await seedRepair();
  const second = await db.task.create({
    data: { themeId: fixture.themeId, title: '2つ目の枠', status: 'in-progress' },
  });
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: { companionTasksJson: JSON.stringify([{ taskId: second.id, since: 1 }]) },
  });
  const secondItem = await db.workflowQueueItem.create({
    data: {
      themeId: fixture.themeId,
      taskId: second.id,
      status: 'running',
      currentPhase: 'in_progress',
      startedAt: new Date(),
    },
  });

  expect(await companion(fixture)).toMatchObject({ reason: 'ci_repair' });
  expect(await members(fixture.themeId)).not.toContain(fixture.taskId);
  expect(await storedResult(fixture.itemId)).toContain('ci_repair.waiting_for_boundary');

  await db.workflowQueueItem.update({
    where: { id: secondItem.id },
    data: { status: 'completed', completedAt: new Date() },
  });
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: { companionTasksJson: null },
  });
  expect(await reserveNormalSelection(pg, fixture.themeId, fixture.prerequisiteId, true)).toBe(
    false,
  );
  expect((await queue.dequeue())?.id).toBe(fixture.itemId);
}, 60_000);

test('承認後の待ちの行は選定を止めない', async () => {
  const { id: themeId } = await db.theme.create({ data: { name: '承認待ちの検証' } });
  const task = await db.task.create({
    data: { themeId, title: '1857', status: 'in-progress', workflowStatus: 'plan_created' },
  });
  await db.themeAutoRun.create({ data: { themeId, enabled: true, status: 'running' } });
  const item = await db.workflowQueueItem.create({
    data: {
      themeId,
      taskId: task.id,
      status: 'queued',
      currentPhase: 'plan_created',
      result: JSON.stringify({
        parked: {
          kind: 'approval',
          peerTaskIds: [],
          peerPrNumbers: [],
          files: [],
          since: new Date().toISOString(),
          until: null,
          reason: 'plan awaiting human approval',
        },
      }),
    },
  });
  expect(await queue.dequeue()).toBeNull();
  await db.task.update({ where: { id: task.id }, data: { workflowStatus: PHASE } });

  const selected = await selectNextTask(
    pg,
    themeId,
    'priority',
    [],
    await getGlobalAutoRunActiveCount(pg),
  );
  expect(selected).toMatchObject({ found: true, taskId: task.id });
  expect(await reserveNormalSelection(pg, themeId, task.id, false)).toBe(true);
  expect((await itemRow(item.id)).result ?? '').not.toContain('plan awaiting human approval');
  expect((await queue.dequeue())?.id).toBe(item.id);
}, 60_000);

test('停止した項目は park しない', async () => {
  const fixture = await seedRepair();
  const item = await queue.dequeue();
  expect(item?.id).toBe(fixture.itemId);
  const { runClaimed } = await import('./dependency-wait.test-support');
  await runClaimed(fixture, item!, async () => {
    await db.workflowQueueItem.update({
      where: { id: fixture.itemId },
      data: { status: 'cancelled', completedAt: new Date() },
    });
    return recheckHold(fixture.peerId);
  });

  const row = await itemRow(fixture.itemId);
  expect(row.status).toBe('cancelled');
  expect(row.result ?? '').not.toContain('"parked"');
}, 60_000);

test('同じ待ちは1回だけ解除する', async () => {
  const fixture = await seedRepair();
  await holdClaimed(fixture, recheckHold(fixture.peerId));
  await finishPeer(fixture);

  await Promise.all([
    releaseCiRepairDependencyWaits(pg, fixture.themeId),
    releaseCiRepairDependencyWaits(pg, fixture.themeId),
  ]);
  const released = await storedResult(fixture.itemId);
  expect(released).not.toStartWith('{"parked":');
  expect(released).toContain('"slotReturned":true');
}, 60_000);
