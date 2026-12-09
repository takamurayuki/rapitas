/**
 * workflow-runner.plan-approval.test
 *
 * The 'plan_created' branch of WorkflowRunner: the auto-approve precedence
 * (task-level > user-level > per-subtask), the wait-for-approval path, the hold
 * while a plan critique runs, and the iteration budget around that branch.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  WorkflowRunner,
  QUEUE_ITEM,
  fixtures,
  state,
  runAndSettle,
  startItem,
  settleItem,
  resetMocks,
  resetRunner,
  queueMock,
  updateStatusMock,
  taskUpdateManyMock,
  resolveTaskWorkflowStateMock,
  broadcastItemUpdateCalls,
  recordedTransitions,
  raiseDecisionQuestionMock,
  evaluatePlanGrowthMock,
  transitionCreateMock,
} from './workflow-runner.phases.test-support';
import { registerCritique } from './phase-critic/critic-inflight';

/** Runs one pass with an iteration budget of 1. */
async function runWithBudgetOfOne(): Promise<void> {
  const previous = process.env.RAPITAS_RUNNER_MAX_ITERATIONS;
  process.env.RAPITAS_RUNNER_MAX_ITERATIONS = '1';
  try {
    await runAndSettle(WorkflowRunner.getInstance());
  } finally {
    if (previous === undefined) delete process.env.RAPITAS_RUNNER_MAX_ITERATIONS;
    else process.env.RAPITAS_RUNNER_MAX_ITERATIONS = previous;
  }
}

describe('WorkflowRunner — plan_created auto-approve', () => {
  beforeEach(() => {
    resetMocks();
    resetRunner();
  });

  test('task-level autoApprovePlan advances without waiting', async () => {
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
    fixtures.states = [
      state({ workflowStatus: 'plan_created' }),
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).toHaveBeenCalledWith({
      where: {
        id: QUEUE_ITEM.taskId,
        workflowStatus: 'plan_created',
        updatedAt: fixtures.updatedAt,
      },
      data: { workflowStatus: 'plan_approved', status: 'in-progress' },
    });
    expect(evaluatePlanGrowthMock).toHaveBeenCalledWith(QUEUE_ITEM.taskId, {
      approver: 'system',
      redispatch: false,
    });
    expect(transitionCreateMock).toHaveBeenCalledTimes(1);
    expect(transitionCreateMock).toHaveBeenCalledWith({
      data: expect.objectContaining({ cause: 'auto_approve_plan', toStatus: 'plan_approved' }),
    });
    expect(broadcastItemUpdateCalls).toContainEqual({
      event: 'phase_completed',
      phase: 'plan_created',
    });
  });

  test('user-level autoApprovePlan advances when the task flag is unset', async () => {
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: false, parentId: null };
    fixtures.userSettings = { autoApprovePlan: true };
    fixtures.states = [
      state({ workflowStatus: 'plan_created' }),
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).toHaveBeenCalledTimes(1);
  });

  test('per-subtask autoApproveSubtaskPlan advances a subtask when other flags are off', async () => {
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: false, parentId: 99 };
    fixtures.userSettings = { autoApprovePlan: false, autoApproveSubtaskPlan: true };
    fixtures.states = [
      state({ workflowStatus: 'plan_created', parentId: 99 }),
      state({ workflowStatus: 'completed', status: 'done', parentId: 99 }),
    ];
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).toHaveBeenCalledTimes(1);
  });

  test('a failed approval record does not announce the approval', async () => {
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
    fixtures.states = [state({ workflowStatus: 'plan_created' })];
    transitionCreateMock.mockImplementationOnce(() => Promise.reject(new Error('write failed')));
    await runAndSettle(WorkflowRunner.getInstance());

    expect(transitionCreateMock).toHaveBeenCalledTimes(1);
    expect(broadcastItemUpdateCalls).not.toContainEqual({
      event: 'phase_completed',
      phase: 'plan_created',
    });
    // The error leaves the loop and reaches the item's retry path.
    expect(queueMock.retryIfPossible).toHaveBeenCalledWith(QUEUE_ITEM.id, 'write failed');
  });

  test('does not approve while the plan critique is in flight', async () => {
    let settle!: () => void;
    registerCritique(QUEUE_ITEM.taskId, new Promise<void>((resolve) => (settle = resolve)));
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
    // The late verdict bounces the plan, so the re-read no longer sees plan_created.
    fixtures.states = [
      state({ workflowStatus: 'plan_created' }),
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
    const runner = WorkflowRunner.getInstance();
    startItem(runner);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(taskUpdateManyMock).not.toHaveBeenCalled();

    settle();
    await settleItem(runner);
    expect(taskUpdateManyMock).not.toHaveBeenCalled();
    expect(resolveTaskWorkflowStateMock).toHaveBeenCalledTimes(2);
  });

  test('a plan contradicting an operator decision is not approved, and the runner asks', async () => {
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
    fixtures.decisionStatus = 'conflict';
    fixtures.states = [state({ workflowStatus: 'plan_created' })];
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).not.toHaveBeenCalled();
    expect(raiseDecisionQuestionMock).toHaveBeenCalledTimes(1);
    expect(updateStatusMock).toHaveBeenCalledWith(QUEUE_ITEM.id, 'queued', {
      currentPhase: 'awaiting_question',
    });
    expect(updateStatusMock).not.toHaveBeenCalledWith(
      QUEUE_ITEM.id,
      'waiting_approval',
      expect.anything(),
    );
  });

  test('no auto-approve flag set waits for manual approval', async () => {
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: false, parentId: null };
    fixtures.userSettings = { autoApprovePlan: false };
    fixtures.states = [state({ workflowStatus: 'plan_created' })];
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).not.toHaveBeenCalled();
    expect(updateStatusMock).toHaveBeenCalledWith(QUEUE_ITEM.id, 'waiting_approval', {
      currentPhase: 'plan_created',
    });
    expect(broadcastItemUpdateCalls).toContainEqual({
      event: 'waiting_approval',
      phase: 'plan_created',
    });
    // Only one resolveTaskWorkflowState read should occur — the loop must stop, not spin.
    expect(resolveTaskWorkflowStateMock).toHaveBeenCalledTimes(1);
  });
});

describe('WorkflowRunner — plans that need a human (task 1601)', () => {
  const planFor = (path: string) => ['## 変更予定ファイル', '', `- ${path}`].join('\n');

  beforeEach(() => {
    resetMocks();
    resetRunner();
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: false, parentId: null };
    fixtures.userSettings = { autoApprovePlan: true };
    fixtures.states = [
      state({ workflowStatus: 'plan_created' }),
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
  });

  test.each(['`rapitas-backend/prisma/schema/task.prisma`'])(
    'waits for a human on %s despite the global setting',
    async (path) => {
      fixtures.planContent = planFor(path);
      await runAndSettle(WorkflowRunner.getInstance());

      expect(taskUpdateManyMock).not.toHaveBeenCalled();
      expect(updateStatusMock).toHaveBeenCalledWith(QUEUE_ITEM.id, 'waiting_approval', {
        currentPhase: 'plan_created',
      });
      expect(recordedTransitions).toHaveLength(1);
      expect(recordedTransitions[0].cause).toBe('plan_forbidden_change_hold');
      expect(recordedTransitions[0].metadata.paths).toEqual([path.replace(/`/g, '')]);
    },
  );

  // NOTE: Since 2026-12-05 an explicit protected file no longer holds the plan
  // when auto-approve is on; the PR still waits for a person before auto-merge.
  test('approves a plan that changes a protected file despite the hold of task 1601', async () => {
    fixtures.planContent = planFor(
      '`rapitas-backend/services/workflow/phase-critic/phase-critic.ts`',
    );
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(recordedTransitions).toHaveLength(0);
  });

  test('still approves a plan that only leaves a protected path untouched', async () => {
    fixtures.planContent = planFor('.husky/ は触れない');
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(recordedTransitions).toHaveLength(0);
  });

  const declared = (files: string[], row: string) =>
    [
      '## 変更予定ファイル',
      '',
      row,
      '',
      '```json:plan-declaration',
      JSON.stringify({ version: 1, files }),
      '```',
    ].join('\n');

  test('approves a safe declaration even when the prose names a schema file', async () => {
    fixtures.planContent = declared(
      ['src/foo.ts'],
      '| `rapitas-backend/prisma/schema/workflow.prisma` | スキーマ変更は不要 |',
    );
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(recordedTransitions).toHaveLength(0);
  });

  test('全体 glob 宣言は runner でも人の承認を待つ', async () => {
    fixtures.planContent = declared(['**'], '- `src/foo.ts`');
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).not.toHaveBeenCalled();
    expect(updateStatusMock).toHaveBeenCalledWith(QUEUE_ITEM.id, 'waiting_approval', {
      currentPhase: 'plan_created',
    });
    expect(recordedTransitions).toHaveLength(1);
    expect(recordedTransitions[0].cause).toBe('plan_forbidden_change_hold');
    expect(recordedTransitions[0].metadata.paths).toEqual(['**']);
    expect(recordedTransitions[0].metadata.protectedPaths).toEqual(['**']);
  });

  test('holds a schema file listed only in the declaration, with the override steps', async () => {
    fixtures.planContent = declared(
      ['rapitas-backend/prisma/schema/workflow.prisma'],
      '- `src/foo.ts`',
    );
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateManyMock).not.toHaveBeenCalled();
    expect(recordedTransitions[0].metadata.instruction).toContain('overrideForbiddenChange');
  });

  test('does not approve a version that changed while it was judged', async () => {
    fixtures.planContent = planFor('`src/foo.ts`');
    fixtures.onPlanRead = () => {
      fixtures.updatedAt = new Date(1);
    };
    await runAndSettle(WorkflowRunner.getInstance());

    // The write is attempted, misses on the judged version, and records nothing.
    expect(taskUpdateManyMock).toHaveBeenCalledTimes(1);
    expect(transitionCreateMock).not.toHaveBeenCalled();
    expect(broadcastItemUpdateCalls).not.toContainEqual({
      event: 'phase_completed',
      phase: 'plan_created',
    });
    // The loop re-reads the status instead of assuming the approval happened.
    expect(resolveTaskWorkflowStateMock).toHaveBeenCalledTimes(2);
  });
});

describe('WorkflowRunner — iteration budget', () => {
  beforeEach(() => {
    resetMocks();
    resetRunner();
  });

  test('an item finished on the last allowed iteration is not failed as budget-exhausted', async () => {
    fixtures.states = [state({ workflowStatus: 'completed', status: 'done' })];
    await runWithBudgetOfOne();

    expect(updateStatusMock).toHaveBeenCalledWith(
      QUEUE_ITEM.id,
      'completed',
      expect.objectContaining({ currentPhase: 'completed' }),
    );
    expect(queueMock.retryIfPossible).not.toHaveBeenCalled();
    expect(updateStatusMock).not.toHaveBeenCalledWith(QUEUE_ITEM.id, 'failed', expect.anything());
  });

  test('a pass beyond the budget still fails the item', async () => {
    fixtures.planApproval = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
    fixtures.states = [
      state({ workflowStatus: 'plan_created' }),
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
    await runWithBudgetOfOne();

    expect(queueMock.retryIfPossible).toHaveBeenCalledWith(
      QUEUE_ITEM.id,
      `Maximum iterations (1) exceeded for task ${QUEUE_ITEM.taskId}`,
    );
  });
});
