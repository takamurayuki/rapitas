/**
 * escalateAbandonedBlocked tests: which blocked tasks reach a human, and with which reason.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { MAX_PR_RECOVERY_ATTEMPTS } from '../../services/workflow/blocked-task-policy';
import {
  installBlockedReconcilerMocks,
  resetBlockedReconcilerMocks,
  mockPrisma,
  resolveBlockedTaskEvidence,
  escalateBlockedTask,
  reescalateIfOverdue,
  NOW,
  blockedTask,
} from '../helpers/workflow-reconciler-blocked-mocks';

installBlockedReconcilerMocks();

const { escalateAbandonedBlocked } =
  await import('../../services/workflow/workflow-reconciler-blocked');

const ANCIENT = new Date(NOW - 3 * 24 * 60 * 60 * 1000); // 3日前（再試行対象外の古さ）

beforeEach(() => {
  resetBlockedReconcilerMocks();
});

describe('escalateAbandonedBlocked（受入基準5まわり・プレモーテム2）', () => {
  test('retryable と分類されるタスクはエスカレーションされない（requeue が担当）', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask()]); // 1h前・repairs 0・attempts 0

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(0);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test('awaiting_question は理由 awaiting_question でエスカレーションされる', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ id: 597, workflowStatus: 'awaiting_question' }),
    ]);

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect((call[1] as { id: number }).id).toBe(597);
    expect(call[2]).toBe('awaiting_question');
    // task 770: 呼び出し元が保持する t.workflowStatus が末尾引数として伝搬すること
    expect(call[5]).toBe('awaiting_question');
  });

  test('検証不能の保留（verification_unverifiable_hold 遷移あり）は verification_unverifiable でエスカレーションされる', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ id: 912 })]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(where.cause === 'verification_unverifiable_hold' ? 1 : 0);
    });

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect((call[1] as { id: number }).id).toBe(912);
    expect(call[2]).toBe('verification_unverifiable');
  });

  test('2日超の古い blocked は abandoned_old でエスカレーションされる（条件4の救済）', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ updatedAt: ANCIENT })]);

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect(call[2]).toBe('abandoned_old');
  });

  test('再試行上限到達 (attempts >= 2) は retry_cap_exhausted でエスカレーションされる', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask()]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(where.cause === 'blocked_auto_retry' ? 2 : 0);
    });

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect(call[2]).toBe('retry_cap_exhausted');
  });

  test('task 713: verify_pr_not_created が累計でMAX_PR_RECOVERY_ATTEMPTSに達したタスクは pr_recovery_exhausted でエスカレーションされる', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ id: 705 })]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(
        where.cause === 'verify_pr_not_created' ? MAX_PR_RECOVERY_ATTEMPTS : 0,
      );
    });

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect(call[2]).toBe('pr_recovery_exhausted');
  });

  test('task873/948: 未着地PRの手動是正保留（manual_correction_pr_not_landed 遷移あり）は manual_correction_pending でエスカレーションされ、retryable としてスキップされない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ id: 873 })]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(where.cause === 'manual_correction_pr_not_landed' ? 1 : 0);
    });

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect((call[1] as { id: number }).id).toBe(873);
    expect(call[2]).toBe('manual_correction_pending');
  });

  test('task 619: 非収束打ち切り済みタスクは verify_no_convergence でエスカレーションに渡る（二重試行しない）', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ id: 614 })]);
    // 修復予算・再試行上限とも未到達でも、非収束遷移があれば retryable 扱いにしない
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
      const where = (args as { where: { cause: string } }).where;
      return Promise.resolve(where.cause === 'verify_repair_non_convergence' ? 1 : 0);
    });

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect((call[1] as { id: number }).id).toBe(614);
    expect(call[2]).toBe('verify_no_convergence');
  });

  test('成功証拠のあるタスクはエスカレーションしない（是正パスの担当）', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ workflowStatus: 'awaiting_question' }),
    ]);
    resolveBlockedTaskEvidence.mockResolvedValue({ isSuccess: true, source: 'linked_pr' });

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(0);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test('task 703: escalateBlockedTask が false（既にエスカレーション済み）→ reescalateIfOverdue が同じ task/classification/nowMs で呼ばれ、戻り値が escalated 件数に反映される', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ id: 666, workflowStatus: 'awaiting_question' }),
    ]);
    escalateBlockedTask.mockResolvedValue(false);
    reescalateIfOverdue.mockResolvedValue(true);

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    expect(reescalateIfOverdue).toHaveBeenCalledTimes(1);
    const call = reescalateIfOverdue.mock.calls[0] as unknown[];
    expect((call[1] as { id: number }).id).toBe(666);
    expect(call[2]).toBe('awaiting_question');
    expect(call[3]).toBe(NOW);
  });

  test('task 703: escalateBlockedTask が true（今回初めて発火）→ reescalateIfOverdue は呼ばれない', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ workflowStatus: 'awaiting_question' }),
    ]);
    escalateBlockedTask.mockResolvedValue(true);

    const escalated = await escalateAbandonedBlocked(NOW);

    expect(escalated).toBe(1);
    expect(reescalateIfOverdue).not.toHaveBeenCalled();
  });
});
