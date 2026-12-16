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
  prFailureRows,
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

  test('classify blocked exclusion through workflow-reconciler-blocked reads the relocated cause constants (task 1953)', async () => {
    // NOTE: the causes now live in blocked-task-causes.ts; the reconciler must still query by them.
    const { VERIFY_NON_CONVERGENCE_CAUSE, VERIFICATION_UNVERIFIABLE_HOLD_CAUSE } =
      await import('../../services/workflow/blocked-task-causes');
    for (const [cause, reason] of [
      [VERIFY_NON_CONVERGENCE_CAUSE, 'verify_no_convergence'],
      [VERIFICATION_UNVERIFIABLE_HOLD_CAUSE, 'verification_unverifiable'],
    ] as const) {
      escalateBlockedTask.mockClear();
      mockPrisma.task.findMany.mockResolvedValue([blockedTask({ id: 1953 })]);
      mockPrisma.workflowTransition.count.mockImplementation((args: unknown) => {
        const where = (args as { where: { cause: string } }).where;
        return Promise.resolve(where.cause === cause ? 1 : 0);
      });

      expect(await escalateAbandonedBlocked(NOW)).toBe(1);
      expect((escalateBlockedTask.mock.calls[0] as unknown[])[2]).toBe(reason);
    }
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

describe('同じ理由の PR 未作成は理由つきで人に上げる（task 1862）', () => {
  const NOT_CREATED = 'verify_pr_not_created';
  const conflict = {
    reason: 'base(develop)とのマージ競合を自動解消できませんでした',
    conflictRecord: {
      version: 1,
      baseBranch: 'develop',
      files: [
        { path: 'src/a.ts', type: 'other' },
        { path: 'src/b.ts', type: 'other' },
      ],
      types: ['other'],
      nextEntry: 'resolve_conflicts_first',
    },
  };
  const arm = (causes: string[]) => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ id: 1654 })]);
    mockPrisma.workflowTransition.count.mockImplementation((args: unknown) =>
      Promise.resolve((args as { where: { cause: string } }).where.cause === NOT_CREATED ? 1 : 0),
    );
    mockPrisma.workflowTransition.findMany.mockResolvedValue(prFailureRows(causes, conflict));
  };

  test('repeat escalation names the same reason and files', async () => {
    arm([NOT_CREATED, 'verify_pr_retry_lightweight']);

    expect(await escalateAbandonedBlocked(NOW)).toBe(1);

    const call = escalateBlockedTask.mock.calls[0] as unknown[];
    expect(call[2]).toBe('pr_recovery_exhausted');
    expect(call[4]).toContain('同じ理由で連続して失敗しました');
    expect(call[4]).toContain('マージ競合');
    expect(call[4]).toContain('src/a.ts, src/b.ts');
    expect(call[6]).toEqual({ repeatable: true });
  });

  test('second pass does not re-notify', async () => {
    arm([NOT_CREATED, 'verify_pr_retry_lightweight', 'blocked_escalated']);
    escalateBlockedTask.mockResolvedValue(false);

    expect(await escalateAbandonedBlocked(NOW)).toBe(0);

    expect((escalateBlockedTask.mock.calls[0] as unknown[])[6]).toBeUndefined();
    expect(reescalateIfOverdue).toHaveBeenCalledTimes(1);
  });

  test('a single failure stays with the retry pass', async () => {
    arm([NOT_CREATED]);

    expect(await escalateAbandonedBlocked(NOW)).toBe(0);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });
});
