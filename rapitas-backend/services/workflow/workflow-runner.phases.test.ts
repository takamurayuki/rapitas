/**
 * workflow-runner.phases.test
 *
 * Covers the 'completed' and 'plan_created' decision branches inside
 * WorkflowRunner.executeWorkflowItem: completion + subtask propagation, and the
 * auto-approve precedence (task-level > user-level > per-subtask) vs. the
 * wait-for-approval path.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import type { QueueItem } from './workflow-queue';
import type { TaskWorkflowState } from '../task/task-resolver';
import {
  fixtures,
  taskUpdateMock,
  resolveTaskWorkflowStateMock,
  updateStatusMock,
  queueMock,
  advanceWorkflowMock,
  broadcastItemUpdateCalls,
  onSubtaskCompletedMock,
  raiseDecisionQuestionMock,
} from '../../tests/helpers/workflow-runner-phases-mocks';

const { WorkflowRunner } = await import('./workflow-runner');

function resetRunner(): void {
  (WorkflowRunner as unknown as { instance: unknown }).instance = undefined;
}

function resetMocks(): void {
  updateStatusMock.mockClear();
  taskUpdateMock.mockClear();
  advanceWorkflowMock.mockClear();
  onSubtaskCompletedMock.mockClear();
  resolveTaskWorkflowStateMock.mockClear();
  broadcastItemUpdateCalls.length = 0;
  fixtures.dequeueSequence = [];
  fixtures.resolveWorkflowStateSequence = [];
  fixtures.planApprovalRow = null;
  fixtures.userSettingsRow = null;
  fixtures.decisionStatus = 'pass';
  raiseDecisionQuestionMock.mockClear();
}

const QUEUE_ITEM: QueueItem = {
  id: 20,
  taskId: 5,
  orchestraSessionId: null,
  priority: 0,
  status: 'running',
  currentPhase: 'plan_created',
  dependencies: [],
  retryCount: 0,
  maxRetries: 3,
  errorMessage: null,
  queuedAt: new Date(),
  startedAt: new Date(),
  completedAt: null,
};

function state(overrides: Partial<TaskWorkflowState>): TaskWorkflowState {
  return {
    id: QUEUE_ITEM.taskId,
    status: 'in-progress',
    workflowStatus: 'in_progress',
    workflowMode: null,
    parentId: null,
    ...overrides,
  };
}

/**
 * Runs one execution pass to completion. All dependencies resolve instantly, so
 * a pass can finish inside a single microtask burst — faster than a 10ms poll
 * tick can observe "started". Give it a short head start before polling for
 * settle, so stopProcessing() never races the item's own registration (which
 * would otherwise force a "Runner shutdown" abort instead of natural completion).
 */
async function runAndSettle(runner: InstanceType<typeof WorkflowRunner>): Promise<void> {
  fixtures.dequeueSequence = [QUEUE_ITEM, null];
  runner.startProcessing(60_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const deadline = Date.now() + 3000;
  while (runner.getStatus().activeItems > 0) {
    if (Date.now() > deadline) throw new Error('execution did not settle in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await runner.stopProcessing();
}

describe('WorkflowRunner — completion', () => {
  beforeEach(() => {
    resetMocks();
    resetRunner();
  });

  test('completed status finalizes the queue item as completed', async () => {
    fixtures.resolveWorkflowStateSequence = [
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
    const runner = WorkflowRunner.getInstance();
    await runAndSettle(runner);

    expect(updateStatusMock).toHaveBeenCalledWith(
      QUEUE_ITEM.id,
      'completed',
      expect.objectContaining({ currentPhase: 'completed' }),
    );
    expect(broadcastItemUpdateCalls).toContainEqual({
      event: 'workflow_completed',
      phase: 'completed',
    });
    expect(onSubtaskCompletedMock).not.toHaveBeenCalled();
  });

  test('completed subtask propagates completion to its parent', async () => {
    fixtures.resolveWorkflowStateSequence = [
      state({ workflowStatus: 'completed', status: 'done', parentId: 99 }),
    ];
    const runner = WorkflowRunner.getInstance();
    await runAndSettle(runner);

    // onSubtaskCompleted is fired via a fire-and-forget dynamic import — flush microtasks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onSubtaskCompletedMock).toHaveBeenCalledWith(QUEUE_ITEM.taskId);
  });
});

describe('WorkflowRunner — plan_created auto-approve', () => {
  beforeEach(() => {
    resetMocks();
    resetRunner();
  });

  test('task-level autoApprovePlan advances without waiting', async () => {
    fixtures.planApprovalRow = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
    fixtures.resolveWorkflowStateSequence = [
      state({ workflowStatus: 'plan_created' }),
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
    const runner = WorkflowRunner.getInstance();
    await runAndSettle(runner);

    expect(taskUpdateMock).toHaveBeenCalledWith({
      where: { id: QUEUE_ITEM.taskId },
      data: { workflowStatus: 'plan_approved', status: 'in-progress' },
    });
    expect(broadcastItemUpdateCalls).toContainEqual({
      event: 'phase_completed',
      phase: 'plan_created',
    });
  });

  test('user-level autoApprovePlan advances when the task flag is unset', async () => {
    fixtures.planApprovalRow = { id: QUEUE_ITEM.taskId, autoApprovePlan: false, parentId: null };
    fixtures.userSettingsRow = { autoApprovePlan: true };
    fixtures.resolveWorkflowStateSequence = [
      state({ workflowStatus: 'plan_created' }),
      state({ workflowStatus: 'completed', status: 'done' }),
    ];
    const runner = WorkflowRunner.getInstance();
    await runAndSettle(runner);

    expect(taskUpdateMock).toHaveBeenCalledTimes(1);
  });

  test('per-subtask autoApproveSubtaskPlan advances a subtask when other flags are off', async () => {
    fixtures.planApprovalRow = { id: QUEUE_ITEM.taskId, autoApprovePlan: false, parentId: 99 };
    fixtures.userSettingsRow = { autoApprovePlan: false, autoApproveSubtaskPlan: true };
    fixtures.resolveWorkflowStateSequence = [
      state({ workflowStatus: 'plan_created', parentId: 99 }),
      state({ workflowStatus: 'completed', status: 'done', parentId: 99 }),
    ];
    const runner = WorkflowRunner.getInstance();
    await runAndSettle(runner);

    expect(taskUpdateMock).toHaveBeenCalledTimes(1);
  });

  test('a plan contradicting an operator decision is not approved, and the runner does not ask', async () => {
    fixtures.planApprovalRow = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
    fixtures.decisionStatus = 'conflict';
    fixtures.resolveWorkflowStateSequence = [state({ workflowStatus: 'plan_created' })];
    await runAndSettle(WorkflowRunner.getInstance());

    expect(taskUpdateMock).not.toHaveBeenCalled();
    expect(raiseDecisionQuestionMock).not.toHaveBeenCalled();
    expect(updateStatusMock).toHaveBeenCalledWith(QUEUE_ITEM.id, 'waiting_approval', {
      currentPhase: 'plan_created',
    });
  });

  test('no auto-approve flag set waits for manual approval', async () => {
    fixtures.planApprovalRow = { id: QUEUE_ITEM.taskId, autoApprovePlan: false, parentId: null };
    fixtures.userSettingsRow = { autoApprovePlan: false };
    fixtures.resolveWorkflowStateSequence = [state({ workflowStatus: 'plan_created' })];
    const runner = WorkflowRunner.getInstance();
    await runAndSettle(runner);

    expect(taskUpdateMock).not.toHaveBeenCalled();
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

describe('WorkflowRunner — iteration budget', () => {
  beforeEach(() => {
    resetMocks();
    resetRunner();
    queueMock.retryIfPossible.mockClear();
  });

  test('an item finished on the last allowed iteration is not failed as budget-exhausted', async () => {
    const previous = process.env.RAPITAS_RUNNER_MAX_ITERATIONS;
    process.env.RAPITAS_RUNNER_MAX_ITERATIONS = '1';
    try {
      fixtures.resolveWorkflowStateSequence = [
        state({ workflowStatus: 'completed', status: 'done' }),
      ];
      await runAndSettle(WorkflowRunner.getInstance());
    } finally {
      if (previous === undefined) delete process.env.RAPITAS_RUNNER_MAX_ITERATIONS;
      else process.env.RAPITAS_RUNNER_MAX_ITERATIONS = previous;
    }

    expect(updateStatusMock).toHaveBeenCalledWith(
      QUEUE_ITEM.id,
      'completed',
      expect.objectContaining({ currentPhase: 'completed' }),
    );
    expect(queueMock.retryIfPossible).not.toHaveBeenCalled();
    expect(updateStatusMock).not.toHaveBeenCalledWith(QUEUE_ITEM.id, 'failed', expect.anything());
  });

  test('a pass beyond the budget still fails the item', async () => {
    const previous = process.env.RAPITAS_RUNNER_MAX_ITERATIONS;
    process.env.RAPITAS_RUNNER_MAX_ITERATIONS = '1';
    try {
      fixtures.planApprovalRow = { id: QUEUE_ITEM.taskId, autoApprovePlan: true, parentId: null };
      fixtures.resolveWorkflowStateSequence = [
        state({ workflowStatus: 'plan_created' }),
        state({ workflowStatus: 'completed', status: 'done' }),
      ];
      await runAndSettle(WorkflowRunner.getInstance());
    } finally {
      if (previous === undefined) delete process.env.RAPITAS_RUNNER_MAX_ITERATIONS;
      else process.env.RAPITAS_RUNNER_MAX_ITERATIONS = previous;
    }

    expect(queueMock.retryIfPossible).toHaveBeenCalledWith(
      QUEUE_ITEM.id,
      `Maximum iterations (1) exceeded for task ${QUEUE_ITEM.taskId}`,
    );
  });
});
