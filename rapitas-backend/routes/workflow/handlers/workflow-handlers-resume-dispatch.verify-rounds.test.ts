/**
 * workflow-handlers-resume-dispatch.verify-rounds.test
 *
 * Task 1953: the answer to the many-rounds question through the REAL answer dispatcher, the
 * real route glue and the real answer service. 「続ける」 must run its bounce AFTER the
 * task lifecycle lock is released (the bounce takes the same non-reentrant lock).
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

const at = new Date('2026-01-01T00:00:00Z');
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const findFirstTransition = mock(() => Promise.resolve<Record<string, unknown> | null>(null));
const updateMany = mock(() => Promise.resolve({ count: 1 }));
const taskFindUnique = mock(() =>
  Promise.resolve<Record<string, unknown> | null>({
    updatedAt: at,
    workflowStatus: 'awaiting_question',
    title: 'T',
    themeId: null,
  }),
);
const prisma = {
  workflowTransition: { findFirst: findFirstTransition, create: async () => undefined },
  workflowFile: { findFirst: async () => null, findUnique: async () => null },
  task: { updateMany, findUnique: taskFindUnique },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
};
mock.module('../../../config', () => ({ prisma, createLogger: () => noopLogger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));
mock.module('../../../services/workflow/publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: () => Promise.resolve(false),
}));
const recordTransition = mock(() => Promise.resolve());
mock.module('../../../services/workflow/transition-recorder', () => ({ recordTransition }));
const escalateBlockedTask = mock(() => Promise.resolve(true));
mock.module('../../../services/workflow/blocked-task-escalation', () => ({
  escalateBlockedTask,
  BLOCKED_ESCALATED_CAUSE: 'blocked_escalated',
  countEscalatedBlocked: () => Promise.resolve(0),
}));
const writeBlockedTaskWithReason = mock(() => Promise.resolve({}));
mock.module('../../../services/workflow/blocked-task-write', () => ({
  writeBlockedTaskWithReason,
}));

const { withTaskLifecycleLock } = await import('../../../services/workflow/task-lifecycle-lock');
// The real lock is used to prove the bounce is outside it: re-entering would never resolve.
const attemptVerifyRepair = mock((..._a: unknown[]) =>
  withTaskLifecycleLock(1953, async () => ({
    bounced: true,
    newStatus: 'plan_approved',
    attempt: 4,
  })),
);
mock.module('../../../services/workflow/verify-self-repair', () => ({ attemptVerifyRepair }));

const { applyQuestionAnswerByKind } = await import('./workflow-handlers-resume-dispatch');

const PAUSE = {
  id: 9,
  cause: 'verify_rounds_question',
  fromStatus: 'in_progress',
  metadata: {
    kind: 'execution_continuation',
    previousStatus: 'in_progress',
    heldRepair: { currentStatus: 'in_progress', reason: 'r4', verifyContent: 'verify body' },
  },
};
const answer = (selectedKey: string | null) => ({
  taskId: 1953,
  actor: 'user' as const,
  answer: selectedKey ?? '',
  selections: [{ questionId: 'verify_rounds', selectedKey }],
});

beforeEach(() => {
  findFirstTransition.mockReset().mockResolvedValue(PAUSE);
  updateMany.mockReset().mockResolvedValue({ count: 1 });
  recordTransition.mockClear();
  attemptVerifyRepair.mockClear();
  escalateBlockedTask.mockClear();
  writeBlockedTaskWithReason.mockClear();
});

describe('the many-rounds answer through the dispatcher', () => {
  test('continue answer resumes implementer', async () => {
    const result = await applyQuestionAnswerByKind(answer('continue'));
    expect(result.toStatus).toBe('plan_approved');
    expect(attemptVerifyRepair).toHaveBeenCalledTimes(1);
    const call = attemptVerifyRepair.mock.calls[0] as unknown as unknown[];
    expect(call[4]).toMatchObject({ roundsAnswered: true });
    // The slot was claimed and the state handed back before the bounce.
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
  });

  test('stop answer blocks with verify_many_rounds', async () => {
    const result = await applyQuestionAnswerByKind(answer('stop'));
    expect(result.toStatus).toBe('in_progress');
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect((writeBlockedTaskWithReason.mock.calls[0] as unknown as unknown[])[1]).toMatchObject({
      taskId: 1953,
      cause: 'verify_many_rounds',
    });
    expect((escalateBlockedTask.mock.calls[0] as unknown as unknown[])[2]).toBe(
      'verify_many_rounds',
    );
  });

  test('an answer that is not one pick is refused before anything changes', async () => {
    await expect(applyQuestionAnswerByKind(answer(null))).rejects.toMatchObject({
      name: 'ValidationError',
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
  });
});
