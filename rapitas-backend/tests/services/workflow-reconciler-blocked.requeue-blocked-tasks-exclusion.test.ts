/**
 * requeueBlockedTasks tests: which blocked tasks are blindly retried and which are left alone
 * (acceptance 2 and 4).
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  installBlockedReconcilerMocks,
  resetBlockedReconcilerMocks,
  mockPrisma,
  recordTransition,
  attemptPrOnlyRecovery,
  NOW,
  blockedTask,
} from '../helpers/workflow-reconciler-blocked-mocks';

installBlockedReconcilerMocks();

const { correctBlockedByEvidence } =
  await import('../../services/workflow/workflow-reconciler-blocked');
const { requeueBlockedTasks } = await import('../../services/workflow/workflow-reconciler-requeue');

beforeEach(() => {
  resetBlockedReconcilerMocks();
});

describe('requeueBlockedTasks 回帰（受入基準2・4）', () => {
  test('受入2: 成功証拠なしの blocked は従来どおり盲目再試行される（blocked_auto_retry）', async () => {
    // 是正パスは何もしない
    mockPrisma.task.findMany.mockResolvedValue([blockedTask()]);
    const corrected = await correctBlockedByEvidence(NOW);
    expect(corrected).toBe(0);

    // requeue は同じタスクを todo/draft へ戻す
    mockPrisma.task.findMany.mockReset().mockResolvedValue([{ id: 595, workflowStatus: 'draft' }]);
    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(1);
    const tu = mockPrisma.task.update.mock.calls[0][0] as {
      data: { status: string; workflowStatus: string };
    };
    expect(tu.data.status).toBe('todo');
    expect(tu.data.workflowStatus).toBe('draft');
    const rt = recordTransition.mock.calls[0][0] as { cause: string };
    expect(rt.cause).toBe('blocked_auto_retry');
  });

  test('受入4（最重要回帰）: awaiting_question は盲目再試行されない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 578, workflowStatus: 'awaiting_question' }]);

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test('task 619: 非収束打ち切り済み（verify_repair_non_convergence 遷移あり）は盲目再試行されない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 614, workflowStatus: 'draft' }]);
    // 修復予算は残っている（repairs 0 < limit 3）が、非収束遷移が 1 件ある状態
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(where.cause === 'verify_repair_non_convergence' ? 1 : 0);
    });

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });

  test('2026-09-13 task 912: 検証不能で保留中（verification_unverifiable_hold 遷移あり）は盲目再試行されない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 912, workflowStatus: 'verify_done' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(where.cause === 'verification_unverifiable_hold' ? 1 : 0);
    });

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
    expect(attemptPrOnlyRecovery).not.toHaveBeenCalled();
  });

  test('task873/948: 未着地PRの手動是正保留（manual_correction_pr_not_landed 遷移あり）は盲目再試行されない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 873, workflowStatus: 'blocked' }]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(where.cause === 'manual_correction_pr_not_landed' ? 1 : 0);
    });

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(0);
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
    expect(attemptPrOnlyRecovery).not.toHaveBeenCalled();
  });

  test('未着地PRの手動是正保留は手動再試行（task_retried）より後なら解除され、通常の再試行に戻る', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 873, workflowStatus: 'blocked' }]);
    const retriedAt = new Date(NOW - 60_000);
    mockPrisma.activityLog.findFirst.mockResolvedValue({ createdAt: retriedAt });
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string; createdAt?: { gt: Date } } }).where;
      // The correction was recorded BEFORE the manual retry: a windowed query sees 0.
      if (where.cause === 'manual_correction_pr_not_landed')
        return Promise.resolve(where.createdAt?.gt ? 0 : 1);
      return Promise.resolve(0);
    });

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(1);
    expect(mockPrisma.task.update).toHaveBeenCalledTimes(1);
    const rt = recordTransition.mock.calls[0][0] as { cause: string };
    expect(rt.cause).toBe('blocked_auto_retry');
  });

  test('検証不能の保留は手動再試行（task_retried）より前のものなら無視され、通常の再試行に戻る', async () => {
    mockPrisma.task.findMany.mockResolvedValue([{ id: 912, workflowStatus: 'verify_done' }]);
    const retriedAt = new Date(NOW - 60_000);
    mockPrisma.activityLog.findFirst.mockResolvedValue({ createdAt: retriedAt });
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string; createdAt?: { gt: Date } } }).where;
      // The hold was recorded BEFORE the manual retry: a windowed query sees 0.
      if (where.cause === 'verification_unverifiable_hold')
        return Promise.resolve(where.createdAt?.gt ? 0 : 1);
      return Promise.resolve(0);
    });

    const retried = await requeueBlockedTasks(NOW);

    expect(retried).toBe(1);
    expect(mockPrisma.task.update).toHaveBeenCalledTimes(1);
    const rt = recordTransition.mock.calls[0][0] as { cause: string };
    expect(rt.cause).toBe('blocked_auto_retry');
  });
});
