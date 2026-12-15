/**
 * github-outage — a waiting task is not started (task 1732, acceptance 6)
 *
 * Drives the REAL preflight and the REAL selection walk: a parked task is neither started nor
 * picked, and once it is bounced or the wait closes it is picked and started again.
 */
import { describe, test, expect, beforeEach, mock, spyOn } from 'bun:test';
import {
  installPublishHarness,
  useFakeStatusPage,
  resetWorld,
  OUTAGE,
  seedTransition,
  prisma,
  world,
  TASK_ID,
} from './publish-harness';

installPublishHarness();

mock.module('../../../task/task-resolver', () => ({
  resolveTaskWithThemeAndCategory: async () => ({
    ...world.task,
    workflowMode: 'standard',
    workflowModeOverride: 'standard',
  }),
}));
mock.module('../../workflow-disabled', () => ({
  resolveEffectiveWorkflowDisabled: async () => true,
}));

const notify = mock(async () => ({}));
mock.module('../../../communication/notification-service', () => ({ createNotification: notify }));

const { requeueOrphanTasks } = await import('../../workflow-reconciler-requeue');
const { flagOrphanTasks } = await import('../../workflow-reconciler-orphan-flag');
const { runPreflight } = await import('../../workflow-orchestrator-preflight');
const { pickSelectableCandidate } = await import('../../auto-run/auto-run-selection-pick');

const { holdCiRepairForOutage } = await import('../publish-wait');

const pick = () =>
  pickSelectableCandidate(prisma as never, 1, [
    { id: TASK_ID, status: world.task.status as string, workflowStatus: 'verify_done' },
  ]);
const skipped = async () => {
  const r = await runPreflight(TASK_ID);
  return r.done && 'result' in r && r.result.skipped === true;
};

beforeEach(() => {
  resetWorld();
  seedTransition('publish_outage_wait', { metadata: '{"stage":"verify"}' });
});

describe('公開待ちのタスク', () => {
  test('起動前の確認で止める', async () => {
    expect(await skipped()).toBe(true);
  });

  test('自動実行の選定で選ばない', async () => {
    const result = await pick();
    expect(result.found).toBe(false);
    expect(result.rejected?.[0]?.reason).toBe('publish_outage_wait');
  });

  test('差し戻されたら、選定も起動もできる', async () => {
    world.task.workflowStatus = 'plan_approved';
    seedTransition('verify_repair');
    expect(await skipped()).toBe(false);
    expect((await pick()).found).toBe(true);
  });

  test('待ちが閉じたら、選定も起動もできる', async () => {
    seedTransition('publish_outage_closed');
    expect(await skipped()).toBe(false);
    expect((await pick()).found).toBe(true);
  });
});

describe('放置とみなして戻す見回り（CI 修理の回の待ち）', () => {
  const orphan = [{ id: TASK_ID, title: 't', workflowStatus: 'in_progress' }];

  beforeEach(() => {
    resetWorld();
    notify.mockClear();
    world.task.workflowStatus = 'in_progress';
    seedTransition('publish_outage_wait', {
      metadata: '{"stage":"ci_repair","workflowStatus":"in_progress"}',
    });
  });

  test('待ちのタスクは戻さず、停滞の通知も出さない', async () => {
    const list = spyOn(prisma.task, 'findMany').mockResolvedValue(orphan as never);
    expect(await requeueOrphanTasks(Date.now())).toBe(0);
    expect(await flagOrphanTasks(Date.now())).toBe(0);
    expect(world.task.status).toBe('in-progress');
    expect(notify).not.toHaveBeenCalled();
    list.mockRestore();
  });

  test('待ちが閉じれば、今までどおり停滞として扱う', async () => {
    seedTransition('publish_outage_closed');
    const list = spyOn(prisma.task, 'findMany').mockResolvedValue(orphan as never);
    expect(await flagOrphanTasks(Date.now())).toBe(1);
    list.mockRestore();
  });
});

describe('CI 修理の記録から項目を手放すまで', () => {
  test('手放す時点で、起動前の確認はすでに止める', async () => {
    resetWorld();
    await useFakeStatusPage();
    world.status = OUTAGE;
    world.task.workflowStatus = 'in_progress';
    let skippedAtRelease: boolean | null = null;
    const waits = await holdCiRepairForOutage(
      prisma,
      TASK_ID,
      { outcome: 'push_failed' },
      async () => {
        skippedAtRelease = await skipped();
      },
    );
    expect(waits).toBe(true);
    expect(skippedAtRelease as boolean | null).toBe(true);
  });
});
