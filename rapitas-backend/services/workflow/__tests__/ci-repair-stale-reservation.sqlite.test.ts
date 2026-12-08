/**
 * ci-repair-stale-reservation.sqlite.test
 *
 * Task 1877: while a CI repair holds no slot its PR can be merged or turn green
 * on a new head. Such a reservation must not run: it is closed with a record or
 * handed to a person. Both entry points run for real — the release before
 * selection and the queue claim; only git / GitHub reads are replaced.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import {
  PHASE,
  closeDb,
  db,
  itemRow,
  pg,
  queue,
  resetDb,
  taskRow,
} from './dependency-wait.test-support';
import {
  finishPeer,
  holdClaimed,
  members,
  recheckHold,
  seedRepair,
  storedResult,
  type OverlapFixture,
} from './ci-repair-overlap.test-support';

// The claim's human-decision check would read GitHub for the linked PR.
mock.module('../../supervision/decision-inbox-task-check', () => ({
  findPendingDecisionKinds: async () => [],
}));

const { releaseCiRepairDependencyWaits } =
  await import('../auto-run/ci-wait/ci-repair-dependency-release');
const { __setStaleProbeForTests } = await import('../auto-run/ci-wait/ci-repair-stale-reservation');
const { reserveNormalSelection } = await import('../auto-run/ci-wait/ci-repair-admission');
const { settleCiRepairRounds, settleOne, __resetSettleCooldowns } =
  await import('../ci-repair-round/settle');

const PR = 2041;
const VERIFIED = 'd'.repeat(40);
const MERGED_BASE = 'e'.repeat(40);

/** What GitHub and git answer in one case. */
const initialWorld = () => ({
  prState: 'open' as string | null,
  head: MERGED_BASE as string | null,
  bucket: 'pass',
  relation: 'merge_only' as 'merge_only' | 'task_changes',
  reads: 0,
  onRead: async () => {},
});
let world = initialWorld();

const probe = {
  resolveTarget: async () => ({
    prNumber: PR,
    branch: 'bugfix/x',
    cwd: '.',
    baseBranch: 'develop',
  }),
  readPrState: async () => {
    world.reads++;
    await world.onRead();
    return world.prState;
  },
  readPrHead: async () => world.head,
  readChecks: async () => [{ name: 'lint', bucket: world.bucket }],
  readGatesText: () => JSON.stringify({ checks: [{ name: 'lint', mode: 'required' }] }),
  classify: async () => ({ relation: world.relation, mergeCommits: [] }),
  readWorktree: async () => ({ ok: true as const }),
};

afterAll(async () => {
  __setStaleProbeForTests(null);
  await closeDb();
});
beforeEach(async () => {
  await resetDb();
  await db.gitHubPullRequest.deleteMany();
  await db.activityLog.deleteMany();
  __resetSettleCooldowns();
  world = initialWorld();
  __setStaleProbeForTests(probe);
}, 30_000);

/** Give the repair's task an open PR and the verified head of its round. */
async function linkPr(fixture: OverlapFixture): Promise<void> {
  await db.task.update({ where: { id: fixture.taskId }, data: { githubPrId: PR } });
  const integration =
    (await db.gitHubIntegration.findFirst()) ??
    (await db.gitHubIntegration.create({
      data: { repositoryUrl: 'https://github.com/o/r', repositoryName: 'r', ownerName: 'o' },
    }));
  await db.gitHubPullRequest.create({
    data: {
      integrationId: integration.id,
      prNumber: PR,
      title: 'repair',
      state: 'open',
      headBranch: 'bugfix/x',
      baseBranch: 'develop',
      authorLogin: 'o',
      url: 'https://github.com/o/r/pull/2041',
      linkedTaskId: fixture.taskId,
      lastSyncedAt: new Date(),
    },
  });
  await db.workflowTransition.create({
    data: {
      taskId: fixture.taskId,
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      actor: 'system',
      cause: 'verify_passed_awaiting_ci',
      metadata: JSON.stringify({ publishedHead: VERIFIED }),
      createdAt: new Date(Date.now() - 3_600_000),
    },
  });
}

/** The incident's order: held for an overlap, then the opponent ends. */
async function returnedRepair(): Promise<OverlapFixture> {
  const fixture = await seedRepair();
  await holdClaimed(fixture, recheckHold(fixture.peerId));
  await linkPr(fixture);
  await finishPeer(fixture);
  return fixture;
}

/** Release the wait while the PR still needs the repair, so the item is claimable. */
async function releasedRepair(): Promise<OverlapFixture> {
  const fixture = await returnedRepair();
  world.bucket = 'fail';
  await releaseCiRepairDependencyWaits(pg, fixture.themeId);
  expect(await storedResult(fixture.itemId)).not.toStartWith('{"parked":');
  world.bucket = 'pass';
  return fixture;
}

const release = (f: OverlapFixture) => releaseCiRepairDependencyWaits(pg, f.themeId);
const causes = async (taskId: number) =>
  (await db.workflowTransition.findMany({ where: { taskId }, orderBy: { id: 'asc' } })).map(
    (t) => t.cause,
  );

async function expectHandedToPerson(f: OverlapFixture, cause: string): Promise<void> {
  expect(await itemRow(f.itemId)).toMatchObject({ status: 'cancelled' });
  expect((await itemRow(f.itemId)).errorMessage).toBeTruthy();
  const task = await taskRow(f.taskId);
  expect(task.status).toBe('blocked');
  expect(task.haltReason).toBeTruthy();
  expect(task.workflowStatus).toBe(PHASE);
  expect(await causes(f.taskId)).toContain(cause);
  expect(await queue.dequeue()).toBeNull();
}

test('マージ済みの予約は取り消して人に回す', async () => {
  const fixture = await returnedRepair();
  world.prState = 'merged';
  await release(fixture);
  await expectHandedToPerson(fixture, 'ci_repair_stale_pr_merged');
}, 60_000);

test('DB の PR がマージ済みなら GitHub を読まずに人に回す', async () => {
  const fixture = await returnedRepair();
  await db.gitHubPullRequest.updateMany({ data: { state: 'merged' } });
  await release(fixture);
  expect(world.reads).toBe(0);
  await expectHandedToPerson(fixture, 'ci_repair_stale_pr_merged');
}, 60_000);

test('タスクの変更で緑の予約は人に回す', async () => {
  const fixture = await returnedRepair();
  world.relation = 'task_changes';
  await release(fixture);
  await expectHandedToPerson(fixture, 'ci_repair_stale_head_changed');
}, 60_000);

test('解除後に緑になった予約は動かさず閉じる', async () => {
  const fixture = await releasedRepair();
  expect(await queue.dequeue()).toBeNull();

  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'cancelled' });
  expect(await causes(fixture.taskId)).toContain('ci_repair_settled');
  expect(await taskRow(fixture.taskId)).toMatchObject({
    status: 'in-progress',
    workflowStatus: 'verify_done',
  });
}, 60_000);

test('回が閉じた後に残る継続の項目も取り消す', async () => {
  const fixture = await returnedRepair();
  const stored = JSON.parse(await storedResult(fixture.itemId));
  delete stored.ciRepairAdmission;
  stored.ciRepairContinuation = { phase: PHASE, transitionId: 1, slotReturned: true };
  await db.workflowQueueItem.update({
    where: { id: fixture.itemId },
    data: { priority: 50, result: JSON.stringify(stored) },
  });
  await release(fixture);

  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'cancelled' });
  expect(await causes(fixture.taskId)).toContain('ci_repair_settled');
}, 60_000);

test('park 中の予約を自動終了が閉じる', async () => {
  const fixture = await seedRepair();
  await holdClaimed(fixture, recheckHold(fixture.peerId));
  await linkPr(fixture);

  expect(await settleCiRepairRounds(probe)).toEqual([fixture.taskId]);
  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'cancelled' });
}, 60_000);

test('読めない予約は枠を返して待つ', async () => {
  const fixture = await releasedRepair();
  world.prState = null;
  expect(await queue.dequeue()).toBeNull();

  const stored = JSON.parse(await storedResult(fixture.itemId));
  expect(stored.parked).toMatchObject({ kind: 'overlap', peerPrNumbers: [PR] });
  expect(stored.ciRepairAdmission.staleWaitSince).toBeTruthy();
  expect(Date.parse(stored.parked.until) - Date.parse(stored.parked.since)).toBe(5 * 60_000);
  expect(await members(fixture.themeId)).not.toContain(fixture.taskId);
  expect(await reserveNormalSelection(pg, fixture.themeId, fixture.prerequisiteId, false)).toBe(
    true,
  );

  // Before `until` nothing is read again.
  const reads = world.reads;
  await release(fixture);
  expect(world.reads).toBe(reads);
  expect(await db.activityLog.count({ where: { action: 'ci_repair_stale_wait' } })).toBe(1);
}, 60_000);

/** Make the stored wait `waitedMs` old and due for another look. */
async function ageWait(f: OverlapFixture, waitedMs: number): Promise<void> {
  const stored = JSON.parse(await storedResult(f.itemId));
  stored.ciRepairAdmission.staleWaitSince = new Date(Date.now() - waitedMs).toISOString();
  stored.parked.until = new Date(Date.now() - 1000).toISOString();
  await db.workflowQueueItem.update({
    where: { id: f.itemId },
    data: { result: JSON.stringify(stored) },
  });
}

test('確認できないまま60分で人に回す', async () => {
  const fixture = await returnedRepair();
  world.prState = null;
  await release(fixture);
  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'queued' });

  await ageWait(fixture, 59 * 60_000);
  await release(fixture);
  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'queued' });

  await ageWait(fixture, 60 * 60_000);
  await release(fixture);
  await expectHandedToPerson(fixture, 'ci_repair_stale_unconfirmed');
}, 60_000);

test('読めるようになれば待ちの記録を消して解除する', async () => {
  const fixture = await returnedRepair();
  world.prState = null;
  await release(fixture);
  await ageWait(fixture, 10 * 60_000);
  world.prState = 'open';
  world.bucket = 'fail';
  await release(fixture);

  const stored = await storedResult(fixture.itemId);
  expect(stored).not.toStartWith('{"parked":');
  expect(stored).not.toContain('staleWaitSince');
  expect((await queue.dequeue())?.id).toBe(fixture.itemId);
}, 60_000);

test('PR が無い予約はそのまま取得する', async () => {
  const fixture = await seedRepair();
  await holdClaimed(fixture, recheckHold(fixture.peerId));
  await finishPeer(fixture);
  await release(fixture);

  expect((await queue.dequeue())?.id).toBe(fixture.itemId);
  expect(world.reads).toBe(0);
}, 60_000);

test('満枠では GitHub を読まず取得しない', async () => {
  const fixture = await releasedRepair();
  const filler: number[] = [];
  for (const title of ['埋める1', '埋める2']) {
    const task = await db.task.create({
      data: { themeId: fixture.themeId, title, status: 'in-progress' },
    });
    filler.push(task.id);
    await db.workflowQueueItem.create({
      data: {
        themeId: fixture.themeId,
        taskId: task.id,
        status: 'running',
        currentPhase: 'in_progress',
        startedAt: new Date(),
      },
    });
  }
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: {
      currentTaskId: filler[0],
      companionTasksJson: JSON.stringify([{ taskId: filler[1], since: 1 }]),
    },
  });
  queue.setMaxConcurrency(3);
  const reads = world.reads;

  expect(await queue.dequeue()).toBeNull();
  expect(world.reads).toBe(reads);
  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'queued' });
}, 60_000);

test('テーマが止まっていれば GitHub を読まず取得しない', async () => {
  const fixture = await releasedRepair();
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: { status: 'paused' },
  });
  const reads = world.reads;

  expect(await queue.dequeue()).toBeNull();
  expect(world.reads).toBe(reads);
  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'queued' });
}, 60_000);

test('判定後にタスクが変われば何も書かない', async () => {
  const fixture = await returnedRepair();
  world.prState = 'merged';
  world.onRead = async () => {
    await db.task.update({ where: { id: fixture.taskId }, data: { title: '同時の更新' } });
  };
  const before = await storedResult(fixture.itemId);
  await release(fixture);

  expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'queued', result: before });
  expect(await taskRow(fixture.taskId)).toMatchObject({ status: 'in-progress' });
  expect(await causes(fixture.taskId)).not.toContain('ci_repair_stale_pr_merged');
}, 60_000);

test('二重の終了は1回だけ記録する', async () => {
  const fixture = await returnedRepair();
  await Promise.all([release(fixture), release(fixture)]);

  const settled = (await causes(fixture.taskId)).filter((c) => c === 'ci_repair_settled');
  expect(settled).toHaveLength(1);
  expect(await taskRow(fixture.taskId)).toMatchObject({ status: 'in-progress' });
}, 60_000);

test('閉じた回をもう一度閉じようとしても記録は増えない', async () => {
  const fixture = await returnedRepair();
  expect(await settleOne(fixture.taskId, null, probe)).toBeNull();

  expect(await settleOne(fixture.taskId, null, probe)).toMatchObject({
    reason: 'round_already_closed',
  });
  const settled = (await causes(fixture.taskId)).filter((c) => c === 'ci_repair_settled');
  expect(settled).toHaveLength(1);
}, 60_000);
