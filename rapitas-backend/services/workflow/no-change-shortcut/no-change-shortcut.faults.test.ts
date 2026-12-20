/**
 * no-change-shortcut.faults.test
 *
 * Task 2023: an unreadable marker spends no retry, no publication path completes
 * a changed worktree as "no change", and the shortcut holds up against the
 * interleavings and waiting states around it.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ItemLoopDeps } from '../workflow-runner-item-loop';
import type { WorkflowAdvanceResult } from '../workflow-types';
import type { QueueItem } from '../workflow-queue';
import {
  addRun,
  causesOf,
  db,
  dispose,
  planRow,
  runner,
  saveFile,
  seedResearched,
  taskRow,
} from './no-change-shortcut.test-helpers';

mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
const restartWait = await import('../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../../../routes/workflow/handlers/file-save/conflict-pr-merge-state', () => ({
  readConflictPrVerdict: async () => ({ state: 'OPEN', dirty: true }),
}));
const judge = await import('../github-outage/publish-outage-judge');
mock.module('../github-outage/publish-outage-judge', () => ({
  ...judge,
  mayResumePublish: async () => true,
}));
const gate = await import('../github-outage/gate');
mock.module('../github-outage/gate', () => ({
  ...gate,
  outageDeps: () => ({ fetchStatus: async () => null }),
}));
const classify = await import('../github-outage/classify');
mock.module('../github-outage/classify', () => ({
  ...classify,
  classifyStatus: () => ({ kind: 'ok' }),
}));

const { runPreflight } = await import('../workflow-orchestrator-preflight');
const { WorkflowQueueService } = await import('../workflow-queue');
const { runItemPhaseLoop } = await import('../workflow-runner-item-loop');
const { settleItemError } = await import('../workflow-runner-item-errors');
const { publishAfterReviewOverride } = await import('../review-hold-publish');
const resume = await import('../github-outage/publish-resume');
const { holdPublishWait } = await import('../github-outage/publish-wait');
const { recordPublishWait } = await import('../github-outage/publish-wait-records');
const { settlePublication } = await import('../publish/publication-settle');
const { readVerifySha256 } = await import('../verify-jury-completion');
const { currentDiffFingerprint } =
  await import('../../agents/verification/review-diff-fingerprint');
const { reserveVerifyReview, resetVerifyReviewReservations } =
  await import('../verify-review-pending');
const { runVerifyCommitPrCompletion } =
  await import('../../../routes/workflow/handlers/file-save/verify-commit-pr');
const { withdrawShortcut } = await import('./withdraw');
const queue = WorkflowQueueService.getInstance();

afterAll(dispose);
beforeEach(async () => {
  queue.setMaxConcurrency(1);
  await db.workflowQueueItem.deleteMany();
  resetVerifyReviewReservations();
});

const CONFIRMED = '# 検証レポート\n\n## 結論: 修正不要\n\n既存実装で対応済みです。\n';

/** Make the next `times` reads of the transition log fail. */
function breakTransitionReads() {
  const real = db.workflowTransition;
  const fault = { times: 0, hits: 0 };
  const findFirst = ((args: never) => {
    if (fault.times <= 0) return real.findFirst(args);
    fault.times -= 1;
    fault.hits += 1;
    return Promise.reject(new Error('database is locked'));
  }) as typeof real.findFirst;
  const proxy = new Proxy(real, {
    get: (target, key) => (key === 'findFirst' ? findFirst : Reflect.get(target, key)),
  });
  Object.defineProperty(db, 'workflowTransition', { configurable: true, get: () => proxy });
  const restore = () =>
    Object.defineProperty(db, 'workflowTransition', { configurable: true, get: () => real });
  return { fault, restore };
}

async function inShortcut() {
  const seeded = await seedResearched();
  await runPreflight(seeded.taskId);
  await addRun(seeded.taskId, 'workflow-verifier', { worktreePath: seeded.worktree });
  await saveFile(seeded.taskId, 'verify', CONFIRMED);
  return seeded;
}

/** One run of an already claimed item whose phase fails while the marker stays unreadable. */
async function failUnreadable(item: QueueItem, how: 'result' | 'throw', enter: boolean) {
  let fault: ReturnType<typeof breakTransitionReads> | null = null;
  const error = 'spawn ENOENT';
  const deps = {
    queue,
    orchestrator: {
      advanceWorkflow: async (): Promise<WorkflowAdvanceResult> => {
        if (enter) {
          await runPreflight(item.taskId);
          await addRun(item.taskId, 'workflow-verifier', { status: 'failed' });
        }
        fault = breakTransitionReads();
        fault.fault.times = Number.POSITIVE_INFINITY;
        if (how === 'throw') throw new Error(error);
        return { success: false, role: 'verifier', status: 'in_progress', error };
      },
    },
    broadcastItemUpdate: () => {},
    logPhaseTransition: async () => {},
  } as unknown as ItemLoopDeps;
  const execution = { currentPhase: item.currentPhase } as never;
  try {
    await runItemPhaseLoop(deps, item, execution, new AbortController());
  } catch (err) {
    await settleItemError(deps, item, execution, err);
  } finally {
    (fault as ReturnType<typeof breakTransitionReads> | null)?.restore();
  }
  return db.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } });
}

/** The runner's loop around a failing phase, with the marker read broken at the failure. */
async function runBroken(error: string, how: 'result' | 'throw') {
  const { taskId, themeId } = await seedResearched();
  await queue.enqueue({ taskId, themeId });
  const item = (await queue.dequeue())!;
  const broken = breakTransitionReads();
  const deps = {
    queue,
    orchestrator: {
      advanceWorkflow: async (): Promise<WorkflowAdvanceResult> => {
        await runPreflight(taskId);
        await addRun(taskId, 'workflow-verifier', { status: 'failed' });
        broken.fault.times = 1;
        if (how === 'throw') throw new Error(error);
        return { success: false, role: 'verifier', status: 'in_progress', error };
      },
    },
    broadcastItemUpdate: () => {},
    logPhaseTransition: async () => {},
  } as unknown as ItemLoopDeps;
  const execution = { currentPhase: item.currentPhase } as never;
  try {
    await runItemPhaseLoop(deps, item, execution, new AbortController());
  } catch (err) {
    await settleItemError(deps, item, execution, err);
  } finally {
    broken.restore();
  }
  const row = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } });
  return { taskId, row, hits: broken.fault.hits };
}

describe('印の照会が失敗しても再試行回数を消費しない', () => {
  for (const how of ['result', 'throw'] as const) {
    test(
      how,
      async () => {
        const { taskId, row, hits } = await runBroken('spawn ENOENT', how);

        expect(hits).toBe(1);
        expect(row).toMatchObject({ status: 'queued', retryCount: 0 });
        // The next preflight reads the marker again and hands the task to the planner.
        const next = await runPreflight(taskId);
        expect(next.done ? null : next.transition.role).toBe('planner');
      },
      60_000,
    );
  }

  test('時間切れの履歴も増やさない', async () => {
    const { taskId, row } = await runBroken('Execution exceeded its wall-clock timeout', 'result');

    expect(row).toMatchObject({ status: 'queued', retryCount: 0 });
    expect((await causesOf(taskId)).filter((c) => c.includes('wall_clock'))).toEqual([]);
  }, 60_000);

  for (const how of ['result', 'throw'] as const) {
    test(`読めない状態が続いても再試行に数えず、4回目で保留にする（${how}）`, async () => {
      const { taskId, themeId } = await seedResearched();
      await queue.enqueue({ taskId, themeId });
      const rows: Array<{ status: string; retryCount: number }> = [];
      for (let round = 0; round < 4; round++) {
        const item = (await queue.dequeue())!;
        rows.push(await failUnreadable(item, how, round === 0));
      }

      expect(rows.map((r) => r.status)).toEqual(['queued', 'queued', 'queued', 'cancelled']);
      expect(rows.map((r) => r.retryCount)).toEqual([0, 0, 0, 0]);
      expect((await taskRow(taskId)).status).not.toBe('blocked');
      // Once readable again, the next preflight settles the marker.
      const next = await runPreflight(taskId);
      expect(next.done ? null : next.transition.role).toBe('planner');
    }, 60_000);
  }
});

/** Shortcut at verify_done whose verifier left a file behind. */
async function changedAtVerifyDone(change = true) {
  const s = await inShortcut();
  await db.task.update({ where: { id: s.taskId }, data: { workflowStatus: 'verify_done' } });
  if (change) writeFileSync(join(s.worktree!, 'fix.txt'), 'x\n');
  return s;
}

const fakePublisher = () => {
  const calls: number[] = [];
  return {
    calls,
    publisher: {
      performAutoCommitAndPR: async (taskId: number) => {
        calls.push(taskId);
        return { requested: { autoCommit: false, autoCreatePR: false } };
      },
      isNoChangeCompletion: () => false,
      handleVerifyGateBlocked: async () => ({}),
    } as never,
  };
};

const override = async (s: { taskId: number; worktree: string | null }, publisher: never) => {
  const binding = {
    worktreePath: s.worktree!,
    verifySha256: (await readVerifySha256(s.taskId))!,
    diffFingerprint: (await currentDiffFingerprint(s.taskId, s.worktree!))!,
  };
  const hold = { reason: 'ineligible_verifier', findings: [] } as never;
  return publishAfterReviewOverride(s.taskId, CONFIRMED, { binding, hold }, publisher);
};

async function expectNotCompleted(taskId: number) {
  expect((await taskRow(taskId)).workflowStatus).toBe('research_done');
  expect(await causesOf(taskId)).toContain('no_change_shortcut_withdrawn');
  expect(await causesOf(taskId)).not.toContain('verify_no_change_confirmed');
}

describe('差分があれば公開も完了もしない', () => {
  test('上書き公開', async () => {
    const s = await changedAtVerifyDone();
    const { calls, publisher } = fakePublisher();

    expect(await override(s, publisher)).toBe('already_moved');

    expect(calls).toEqual([]);
    await expectNotCompleted(s.taskId);
  }, 60_000);

  // An empty diff has no fingerprint, so an override of it is re-held (behaviour before 2023).
  test('差分の無い上書きは取り下げない', async () => {
    const s = await changedAtVerifyDone(false);
    const { publisher } = fakePublisher();

    expect(await override(s, publisher)).toBe('binding_mismatch');

    expect(await causesOf(s.taskId)).not.toContain('no_change_shortcut_withdrawn');
  }, 60_000);

  test('上書き公開で印が読めなければ保留に戻して公開しない', async () => {
    const s = await changedAtVerifyDone();
    const { calls, publisher } = fakePublisher();
    const broken = breakTransitionReads();
    broken.fault.times = 1;
    try {
      expect(await override(s, publisher)).toBe('binding_mismatch');
    } finally {
      broken.restore();
    }
    expect(calls).toEqual([]);
    expect((await taskRow(s.taskId)).workflowStatus).not.toBe('completed');
  }, 60_000);

  test('GitHub 障害後の再開', async () => {
    const s = await changedAtVerifyDone();
    const { calls, publisher } = fakePublisher();
    await db.task.update({ where: { id: s.taskId }, data: { status: 'in-progress' } });
    expect(await holdPublishWait({ taskId: s.taskId, source: 'test' })).toBe(true);
    await recordPublishWait(db, s.taskId, {
      stage: 'verify',
      workflowStatus: 'verify_done',
      source: 'test',
    });
    await db.agentExecution.updateMany({ data: { status: 'completed' } });
    resume.registerPublishResumePublisher(publisher);
    resume._setPublishResumeDepsForTests({ worktreeExists: () => true });

    await resume.resumePublishWaits();

    expect(calls).toEqual([]);
    await expectNotCompleted(s.taskId);
  }, 60_000);

  test('公開の精算だけでも差分ありは完了しない', async () => {
    const s = await changedAtVerifyDone();
    const { publisher } = fakePublisher();

    const outcome = await settlePublication({
      taskId: s.taskId,
      verifyContent: CONFIRMED,
      source: 'test',
      metadata: {},
      acpr: { requested: { autoCommit: false, autoCreatePR: false } } as never,
      publisher,
    });

    expect(outcome).toBe('already_moved');
    await expectNotCompleted(s.taskId);
  }, 60_000);
});

test('競合PRの検証でも差し戻さず取り下げる', async () => {
  const { taskId } = await changedAtVerifyDone(false);

  await runVerifyCommitPrCompletion({
    taskId,
    fileType: 'verify',
    newStatus: 'verify_done',
    verifyGateBlocked: false,
    staleVerifyRequest: false,
    isConflictResolutionTask: true,
    conflictTask: { title: 't', githubPrId: 5 },
    savedContent: CONFIRMED,
    preferredBaseBranchForVerify: 'develop',
  });

  await expectNotCompleted(taskId);
  expect((await causesOf(taskId)).filter((c) => c === 'verify_repair')).toEqual([]);
}, 60_000);

describe('割り込み', () => {
  test('二重preflightでも印とplanは1つ', async () => {
    const { taskId } = await seedResearched();

    await Promise.allSettled([runPreflight(taskId), runPreflight(taskId)]);

    expect((await causesOf(taskId)).filter((c) => c === 'no_change_shortcut_started')).toHaveLength(
      1,
    );
    expect((await planRow(taskId))?.content).toContain('"files":[]');
  }, 60_000);

  test('取り下げが同時に2回来ても行は1つ', async () => {
    const { taskId } = await inShortcut();
    const before = runner.started;

    const done = await Promise.allSettled([
      withdrawShortcut(taskId, 'a'),
      withdrawShortcut(taskId, 'b'),
    ]);

    expect(done.filter((d) => d.status === 'fulfilled' && d.value)).toHaveLength(1);
    expect(
      (await causesOf(taskId)).filter((c) => c === 'no_change_shortcut_withdrawn'),
    ).toHaveLength(1);
    expect(runner.started - before).toBeLessThanOrEqual(1);
  }, 60_000);

  test('読んだ後に完了したタスクは取り下げで戻らない', async () => {
    const { taskId } = await inShortcut();
    const real = db.$transaction.bind(db);
    // The completion lands between the marker read and the withdrawal's transaction.
    db.$transaction = (async (fn: never) => {
      db.$transaction = real;
      await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'completed' } });
      return real(fn);
    }) as typeof db.$transaction;

    expect(await withdrawShortcut(taskId, 't')).toBe(false);

    expect((await taskRow(taskId)).workflowStatus).toBe('completed');
    db.$transaction = real;
  }, 60_000);
});

describe('受け皿の残りの状態', () => {
  for (const workflowStatus of ['draft', 'plan_created']) {
    test(`${workflowStatus} に戻されたタスクは印を残さない`, async () => {
      const { taskId } = await inShortcut();
      await db.task.update({ where: { id: taskId }, data: { workflowStatus } });

      await runPreflight(taskId);

      expect(await causesOf(taskId)).toContain('no_change_shortcut_withdrawn');
    }, 60_000);
  }

  test('メモリ上の審査予約がある間は取り下げない', async () => {
    const { taskId } = await inShortcut();
    const release = reserveVerifyReview(taskId)!;

    await runPreflight(taskId);

    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_withdrawn');
    release();
  }, 60_000);

  test('必須マージ待ちの間は取り下げない', async () => {
    const { taskId } = await inShortcut();
    await db.workflowTransition.create({
      data: {
        taskId,
        toStatus: 'verify_done',
        actor: 'system',
        cause: 'verify_awaiting_required_merge',
      },
    });

    await runPreflight(taskId);

    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_withdrawn');
  }, 60_000);
});
