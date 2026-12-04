/** CI 修正の取得順を、実キューと独立した SQLite データベースで確認する。 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-ci-admission-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

mock.module('../../../../../config/database', () => ({ prisma: db }));
const config = await import('../../../../../config');
mock.module('../../../../../config', () => ({ ...config, prisma: db }));
const cycleEvents: Array<{ name: string; cause?: string }> = [];
mock.module('../../../../observability', () => ({
  logCycleEvent: (name: string, data: { cause?: string }) =>
    cycleEvents.push({ name, cause: data.cause }),
}));
const restartWait = await import('../../../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));

const { WorkflowQueueService } = await import('../../../workflow-queue');
const { acquireDirectSlot } = await import('../../../workflow-direct-slot');
const { writeThemeReservation } = await import('../../parallel/theme-active-set-reservation');
const { checkThemeRepairBeforeSelection } = await import('../ci-repair-admission');
const queue = WorkflowQueueService.getInstance();

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  cycleEvents.length = 0;
  await db.gitHubIntegration.deleteMany();
  queue.setMaxConcurrency(2);
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.userSettings.deleteMany();
  await db.userSettings.create({
    data: { autoRunMaxConcurrency: 2, autoRunMaxConcurrencyPerTheme: 2 },
  });
});

const mergeChecks = await import('../../../auto-merge-checks');
mock.module('../../../auto-merge-checks', () => ({
  ...mergeChecks,
  blockingChecks: () => new Set(['CI']),
  readPrChecks: async () => [{ name: 'CI', bucket: 'pass' }],
  readIsDraft: async () => false,
}));
const mergePullRequest = mock(async () => ({ success: true, mergeStrategy: 'squash' }));
const gitOps = await import('../../../../agents/orchestrator/git-operations/pr/branch-pr-ops');
mock.module('../../../../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  ...gitOps,
  mergePullRequest,
}));
mock.module('../../../auto-merge-premerge-gate', () => ({
  evaluatePreMergeGate: async () => ({ ok: true }),
  RATCHET_CHECK_NAME: 'file-size ratchet',
}));
mock.module('../../../auto-merge-baseline-drift', () => ({ checkBaselineDrift: async () => {} }));
mock.module('../../../stale-pr-reaper', () => ({ reapStalePrs: async () => ({}) }));
mock.module('../../../pr-state-reconciler', () => ({ reconcilePrStates: async () => ({}) }));
mock.module('../../dev-restart-on-dry', () => ({ maybeRestartForUpdate: async () => false }));
const mergeBarrier = await import('../../../../scheduling/merge-barrier/merge-barrier');
mock.module('../../../../scheduling/merge-barrier/merge-barrier', () => ({
  ...mergeBarrier,
  readMergeBarrierEnabled: () => true,
}));
const prCache = await import('../../open-pr-files-cache');
const openPrs = () => db.gitHubPullRequest.findMany({ where: { state: 'open' } });
mock.module('../../open-pr-files-cache', () => ({
  ...prCache,
  getOpenAutoPrsForTheme: openPrs,
  getOpenAutoPrsForRepository: openPrs,
  getCurrentCiWaitPrFiles: async () => ['src/repair.ts'],
}));

// Task 1537: the claim and the candidate discovery read GitHub and the git remote.
const prDecision = await import('../../open-pr-files-cache-decision');
mock.module('../../open-pr-files-cache-decision', () => ({
  ...prDecision,
  fetchPrDecisionState: async () => ({
    state: 'OPEN',
    files: ['src/repair.ts'],
    headSha: 'h1',
    reviews: [],
  }),
}));
const candidateLink = await import('../../../auto-merge-candidate-link');
mock.module('../../../auto-merge-candidate-link', () => ({
  ...candidateLink,
  defaultCandidateDeps: { checkoutRepository: async () => 'ci/test' },
}));

const { AutoMergeWatcher } = await import('../../../auto-merge-watcher');
const { holdForRequiredMerge } = await import('../../../required-merge-hold');
const { releaseAwaitingCiSlot } = await import('../../auto-run-release-awaiting-ci');

test('マージバリア有効時も CI 待ちの枠で非重複候補が始まり、緑では A だけ完了する', async () => {
  queue.setMaxConcurrency(1);
  await db.userSettings.updateMany({
    data: { autoCreatePRDefault: true, autoMergePRDefault: true },
  });
  const { id: themeId } = await db.theme.create({
    data: { name: 'CI 待ち', workingDirectory: dir },
  });
  const a = await db.task.create({
    data: { themeId, title: '検証済み A', status: 'in-progress', workflowStatus: 'in_progress' },
  });
  const b = await db.task.create({ data: { themeId, title: '非重複候補 B', status: 'todo' } });
  const content = '- `src/other.ts`';
  await db.workflowFile.create({
    data: {
      taskId: b.id,
      fileType: 'plan',
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
      sizeBytes: Buffer.byteLength(content),
    },
  });
  await db.themeAutoRun.create({
    data: { themeId, status: 'running', enabled: true, currentTaskId: a.id },
  });
  const integration = await db.gitHubIntegration.create({
    data: {
      repositoryUrl: 'https://example.invalid/ci/test',
      repositoryName: 'test',
      ownerName: 'ci',
    },
  });
  await db.gitHubPullRequest.create({
    data: {
      integrationId: integration.id,
      prNumber: 77,
      linkedTaskId: a.id,
      state: 'open',
      title: '検証済み A',
      headBranch: 'fix-a',
      baseBranch: 'develop',
      authorLogin: 'ci',
      url: 'https://example.invalid/ci/test/pull/77',
      lastSyncedAt: new Date(),
    },
  });
  const item = await queue.enqueue({ themeId, taskId: a.id });
  expect((await queue.dequeue())?.id).toBe(item.id);
  expect(
    await holdForRequiredMerge({ taskId: a.id, fromStatus: 'in_progress', source: 'test' }),
  ).toBe(true);
  expect(await releaseAwaitingCiSlot(db as never, themeId, a.id, 'priority', 1, new Map())).toBe(
    true,
  );
  expect(await db.workflowQueueItem.findUnique({ where: { id: item.id } })).toMatchObject({
    status: 'completed',
    currentPhase: 'awaiting_ci',
  });
  expect((await db.themeAutoRun.findFirstOrThrow({ where: { themeId } })).currentTaskId).toBe(b.id);
  expect(cycleEvents).toContainEqual({ name: 'task.skipped', cause: 'awaiting_ci_slot_released' });
  const runningB = await queue.dequeue();
  expect(runningB?.taskId).toBe(b.id);
  const before = await db.workflowQueueItem.findUnique({ where: { id: runningB!.id } });

  const watcher = AutoMergeWatcher.getInstance();
  await watcher.tick();
  await watcher.tick();

  expect(mergePullRequest).toHaveBeenCalledTimes(1);
  expect(await db.task.findUnique({ where: { id: a.id } })).toMatchObject({
    status: 'done',
    workflowStatus: 'completed',
  });
  expect(await db.taskDeliverableCompletion.count({ where: { taskId: a.id } })).toBe(1);
  expect(await db.workflowQueueItem.count({ where: { taskId: a.id, status: 'running' } })).toBe(0);
  expect(await db.workflowQueueItem.findUnique({ where: { id: runningB!.id } })).toEqual(before);
}, 15_000);

async function seed() {
  const { id: themeId } = await db.theme.create({ data: { name: 'CI 修正の優先' } });
  const task = (title: string) =>
    db.task.create({
      data: { themeId, title, status: 'in-progress', workflowStatus: 'plan_approved' },
    });
  const [a, b, c] = await Promise.all([task('修正 A'), task('実行中 B'), task('通常候補 C')]);
  const run = await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: b.id },
  });
  const running = await db.workflowQueueItem.create({
    data: { themeId, taskId: b.id, status: 'running', startedAt: new Date(1_000) },
  });
  const transition = await db.workflowTransition.create({
    data: {
      taskId: a.id,
      actor: 'system',
      cause: 'ci_repair',
      toStatus: 'plan_approved',
      metadata: '{"attempt":1}',
    },
  });
  const repair = await db.workflowQueueItem.create({
    data: {
      themeId,
      taskId: a.id,
      priority: 60,
      currentPhase: 'plan_approved',
      queuedAt: new Date(3_000),
      result: JSON.stringify({
        ciRepairAdmission: { transitionId: transition.id, attempt: 1, state: 'pending' },
      }),
    },
  });
  return { a, c, run, repair, running, themeId };
}

test.each([60, 90])(
  '通常候補の優先度が %i でも空き枠では CI 修正を先に取得する',
  async (priority) => {
    const { a, c, run, running, repair, themeId } = await seed();
    await db.workflowQueueItem.create({
      data: { themeId, taskId: c.id, priority, queuedAt: new Date(2_000) },
    });
    const picked = await queue.dequeue();
    expect(await db.workflowQueueItem.findUnique({ where: { id: repair.id } })).toMatchObject({
      status: 'running',
    });
    expect(picked?.id).toBe(repair.id);
    const saved = await db.themeAutoRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(JSON.parse(saved.companionTasksJson ?? '[]')).toEqual([
      { taskId: a.id, since: expect.any(Number) },
    ]);
    expect(await db.workflowQueueItem.findUnique({ where: { id: running.id } })).toEqual(running);
  },
  15_000,
);

test('直行は予約済みの通常候補を先行させず、修正が実取得でその予約枠を取る', async () => {
  const { a, c, run, repair, themeId } = await seed();
  const reserved = JSON.stringify([{ taskId: c.id, since: 2_000 }]);
  await db.themeAutoRun.update({ where: { id: run.id }, data: { companionTasksJson: reserved } });
  const normal = await queue.enqueue({ themeId, taskId: c.id, priority: 90 });
  expect(await acquireDirectSlot(c.id, 2)).toMatchObject({ status: 'slot_unavailable' });
  expect((await queue.dequeue())?.id).toBe(repair.id);
  expect(await db.workflowQueueItem.findUnique({ where: { id: normal.id } })).toMatchObject({
    status: 'queued',
  });
  const updated = await db.themeAutoRun.findUniqueOrThrow({ where: { id: run.id } });
  expect(JSON.parse(updated.companionTasksJson ?? '[]')).toEqual([
    { taskId: a.id, since: expect.any(Number) },
  ]);
}, 15_000);

test('テーマ枠だけが満員のときも実行中の B が境界へ到達するまで A を取得しない', async () => {
  const { repair, running, themeId } = await seed();
  await db.userSettings.updateMany({ data: { autoRunMaxConcurrencyPerTheme: 1 } });
  expect(await checkThemeRepairBeforeSelection(db as never, themeId)).toBe(true);
  expect(await queue.dequeue()).toBeNull();
  const pending = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: repair.id } });
  expect(JSON.parse(pending.result ?? '{}').ciRepairAdmission).toMatchObject({
    state: 'pending',
    victimItemId: running.id,
  });
  expect(await db.workflowQueueItem.findUnique({ where: { id: running.id } })).toEqual(running);
}, 15_000);

test('予約を譲った通常候補は、修正中に全体枠だけが空いても取得されない', async () => {
  const { a, c, run, repair, running, themeId } = await seed();
  await db.userSettings.updateMany({ data: { autoRunMaxConcurrencyPerTheme: 1 } });
  await db.workflowQueueItem.update({ where: { id: running.id }, data: { status: 'completed' } });
  await db.themeAutoRun.update({ where: { id: run.id }, data: { currentTaskId: c.id } });
  const normal = await queue.enqueue({ taskId: c.id, themeId, priority: 90 });
  expect((await queue.dequeue())?.id).toBe(repair.id);
  const saved = await db.themeAutoRun.findUnique({ where: { id: run.id } });
  expect(saved?.currentTaskId).toBe(a.id);
  expect(await queue.dequeue()).toBeNull();
  expect(await db.workflowQueueItem.findUnique({ where: { id: normal.id } })).toMatchObject({
    status: 'queued',
  });
}, 15_000);
test.each([true, false])(
  '同じ空きを読んだ予約の後着は CAS が0件となる（修正が先=%s）',
  async (repairFirst) => {
    const { a, c, run, running } = await seed();
    const order = repairFirst ? [a.id, c.id] : [c.id, a.id];
    const members = [{ taskId: running.taskId, since: 1_000 }];
    expect(
      await writeThemeReservation(db as never, run as never, [
        ...members,
        { taskId: order[0]!, since: 2_000 },
      ]),
    ).toBe(true);
    expect(
      await writeThemeReservation(db as never, run as never, [
        ...members,
        { taskId: order[1]!, since: 2_000 },
      ]),
    ).toBe(false);
    const saved = await db.themeAutoRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(JSON.parse(saved.companionTasksJson ?? '[]')).toEqual([
      { taskId: order[0], since: 2_000 },
    ]);
  },
  15_000,
);
