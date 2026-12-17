/**
 * verify-rounds-answer tests
 *
 * What 「続ける」 and 「止める」 do to the task (task 1953), with the repair entry and the
 * escalation replaced by spies.
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';

const updateMany = mock(() => Promise.resolve({ count: 1 }));
const update = mock(() => Promise.resolve({}));
const findUnique = mock(() => Promise.resolve({ title: 'T', themeId: null }));
const recordTransition = mock(() => Promise.resolve());
const escalateBlockedTask = mock(() => Promise.resolve(true));
const attemptVerifyRepair = mock(() =>
  Promise.resolve({ bounced: true, newStatus: 'plan_approved', attempt: 4 } as {
    bounced: boolean;
    newStatus?: string;
    attempt?: number;
    stale?: boolean;
    cutoffRecorded?: boolean;
  }),
);
const writeBlockedTaskWithReason = mock(() => Promise.resolve({}));
const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

mock.module('../../config/database', () => ({
  prisma: { task: { updateMany, update, findUnique } },
}));
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger, logger: noopLogger }));
mock.module('../../services/workflow/transition-recorder', () => ({ recordTransition }));
mock.module('../../services/workflow/blocked-task-escalation', () => ({
  escalateBlockedTask,
  BLOCKED_ESCALATED_CAUSE: 'blocked_escalated',
  countEscalatedBlocked: () => Promise.resolve(0),
}));
mock.module('../../services/workflow/blocked-task-write', () => ({ writeBlockedTaskWithReason }));
mock.module('../../services/workflow/verify-self-repair', () => ({ attemptVerifyRepair }));

const { applyVerifyRoundsAnswer } = await import('../../services/workflow/verify-rounds-answer');

const held = {
  currentStatus: 'in_progress',
  reason: 'r4',
  verifyContent: 'verify body',
  findings: [{ a: 1 }],
};
const input = (choice: 'continue' | 'stop') => ({
  taskId: 1953,
  choice,
  previousStatus: 'in_progress',
  held,
  actor: 'user' as const,
  extraMetadata: {},
});
const causes = () =>
  recordTransition.mock.calls.map((c) => (c as unknown as [{ cause: string }])[0].cause);

describe('applyVerifyRoundsAnswer', () => {
  beforeEach(() => {
    for (const m of [
      updateMany,
      update,
      findUnique,
      recordTransition,
      escalateBlockedTask,
      attemptVerifyRepair,
      writeBlockedTaskWithReason,
    ])
      m.mockClear();
  });

  test('stop answer blocks with verify_many_rounds', async () => {
    const r = await applyVerifyRoundsAnswer(input('stop'));
    expect(r.afterLock).toBeUndefined();
    expect(writeBlockedTaskWithReason.mock.calls[0]).toMatchObject([
      expect.anything(),
      { taskId: 1953, cause: 'verify_many_rounds' },
    ]);
    const args = escalateBlockedTask.mock.calls[0] as unknown as unknown[];
    expect(args[2]).toBe('verify_many_rounds');
    expect(causes()).toEqual(['verify_rounds_answered']);
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
  });

  test('continue answer resumes implementer', async () => {
    const r = await applyVerifyRoundsAnswer(input('continue'));
    // Nothing runs under the caller's lock except the state hand-back: the bounce takes the lock itself.
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect(escalateBlockedTask).not.toHaveBeenCalled();
    expect(await r.afterLock?.()).toBe('plan_approved');
    const call = attemptVerifyRepair.mock.calls[0] as unknown as unknown[];
    expect(call.slice(0, 4)).toEqual([1953, 'in_progress', 'r4', 'verify body']);
    expect(call[4]).toMatchObject({ roundsAnswered: true, missGate: 'none', findings: [{ a: 1 }] });
    expect(causes()).toEqual(['verify_rounds_answered', 'verify_rounds_continue']);
  });

  test('continue records nothing when the bounce did not happen, and blocks when the budget is gone', async () => {
    attemptVerifyRepair.mockResolvedValueOnce({ bounced: false });
    const r = await applyVerifyRoundsAnswer(input('continue'));
    await r.afterLock?.();
    expect(causes()).toEqual(['verify_rounds_answered']);
    expect((escalateBlockedTask.mock.calls[0] as unknown as unknown[])[2]).toBe(
      'verify_repair_exhausted',
    );
  });

  test('continue does nothing more when the bounce was stale (the task moved on)', async () => {
    attemptVerifyRepair.mockResolvedValueOnce({ bounced: false, stale: true });
    const r = await applyVerifyRoundsAnswer(input('continue'));
    await r.afterLock?.();
    expect(causes()).toEqual(['verify_rounds_answered']);
    expect(escalateBlockedTask).not.toHaveBeenCalled();
    expect(writeBlockedTaskWithReason).not.toHaveBeenCalled();
  });
});
