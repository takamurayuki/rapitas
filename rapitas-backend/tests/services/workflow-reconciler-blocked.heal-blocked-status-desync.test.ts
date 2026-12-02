/**
 * healBlockedStatusDesync tests: recovery of a status / workflowStatus mismatch (task 802).
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  installBlockedReconcilerMocks,
  resetBlockedReconcilerMocks,
  mockPrisma,
  recordTransition,
  NOW,
  OLD,
  blockedTask,
} from '../helpers/workflow-reconciler-blocked-mocks';

installBlockedReconcilerMocks();

const { healBlockedStatusDesync } =
  await import('../../services/workflow/workflow-reconciler-blocked');

beforeEach(() => {
  resetBlockedReconcilerMocks();
});

describe('healBlockedStatusDesync（task 802: status/workflowStatus 不整合の復旧）', () => {
  const BLOCKED_AT = new Date(NOW - 30 * 60 * 1000);

  function mockTransitions(opts: { hasBlocked: boolean; hasUserAdvance: boolean }) {
    mockPrisma.workflowTransition.findFirst.mockImplementation(
      (args: { where: { toStatus?: string; actor?: string } }) => {
        if (args.where.toStatus === 'blocked') {
          return Promise.resolve(opts.hasBlocked ? { createdAt: BLOCKED_AT } : null);
        }
        if (args.where.actor === 'user') {
          return Promise.resolve(opts.hasUserAdvance ? { id: 1 } : null);
        }
        return Promise.resolve(null);
      },
    );
  }

  test('status=blocked + workflowStatus=plan_approved + actor:user遷移ありで status のみ todo へ復旧される', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ id: 800, workflowStatus: 'plan_approved' }),
    ]);
    mockTransitions({ hasBlocked: true, hasUserAdvance: true });

    const healed = await healBlockedStatusDesync(NOW);

    expect(healed).toBe(1);
    const tu = mockPrisma.task.updateMany.mock.calls[0][0] as {
      data: { status: string; workflowStatus?: string };
    };
    expect(tu.data.status).toBe('todo');
    expect(tu.data.workflowStatus).toBeUndefined();
    const rt = recordTransition.mock.calls[0][0] as { cause: string; toStatus: string };
    expect(rt.cause).toBe('status_desync_healed');
    expect(rt.toStatus).toBe('plan_approved');
  });

  test('an unrecorded newer block moves the resume evidence cutoff', async () => {
    const reblockedAt = new Date(NOW - 10 * 60 * 1000);
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ workflowStatus: 'plan_approved', updatedAt: reblockedAt }),
    ]);
    mockTransitions({ hasBlocked: true, hasUserAdvance: false });
    expect(await healBlockedStatusDesync(NOW)).toBe(0);
    const query = mockPrisma.workflowTransition.findFirst.mock.calls.find(
      (call) => call[0].where.actor === 'user',
    )[0];
    expect(query.where.createdAt.gt).toEqual(reblockedAt);
    expect(query.where.cause.in).not.toContain('intake_question_answered');
    expect(mockPrisma.task.updateMany).not.toHaveBeenCalled();
  });

  test('a concurrent mutation cannot be counted as a successful heal', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ workflowStatus: 'plan_approved' })]);
    mockTransitions({ hasBlocked: true, hasUserAdvance: true });
    mockPrisma.task.updateMany.mockResolvedValue({ count: 0 });
    expect(await healBlockedStatusDesync(NOW)).toBe(0);
    expect(recordTransition).not.toHaveBeenCalled();
    expect(mockPrisma.task.updateMany.mock.calls[0][0].where).toEqual({
      id: 595,
      status: 'blocked',
      updatedAt: OLD,
    });
  });

  test('workflowStatus=draft（人手先行の痕跡なし）では対象外', async () => {
    mockPrisma.task.findMany.mockResolvedValue([blockedTask({ id: 801, workflowStatus: 'draft' })]);
    mockTransitions({ hasBlocked: true, hasUserAdvance: true });

    const healed = await healBlockedStatusDesync(NOW);

    expect(healed).toBe(0);
    expect(mockPrisma.task.updateMany).not.toHaveBeenCalled();
  });

  test('actor:user 遷移が無い（システム由来の前進のみ）場合は対象外', async () => {
    mockPrisma.task.findMany.mockResolvedValue([
      blockedTask({ id: 802, workflowStatus: 'plan_approved' }),
    ]);
    mockTransitions({ hasBlocked: true, hasUserAdvance: false });

    const healed = await healBlockedStatusDesync(NOW);

    expect(healed).toBe(0);
    expect(mockPrisma.task.updateMany).not.toHaveBeenCalled();
  });
});
