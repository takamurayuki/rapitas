/**
 * workflow-orchestrator.replan.test
 *
 * Covers the implementer plan-validity guard (workflow-orchestrator.ts, the
 * `transition.role === 'implementer' && workflowMode !== 'lightweight'` block):
 *   - lightweight mode has no plan phase, so the guard must be skipped entirely
 *   - a valid plan.md lets the implementer proceed normally
 *   - an invalid/missing plan.md below the replan cap rolls back to 'draft'
 *   - exhausting the cap blocks the task instead of looping (draft→…→rollback forever)
 *
 * A DB-failure variant of the exhausted path (fail-closed count) already lives in
 * workflow-orchestrator-plan-replan.test.ts — this file adds the "clean" (non-error)
 * counter paths so both the below-cap and at-cap branches are covered without
 * relying on a rejected count() query.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  makeTask,
  taskFindUniqueMock,
  taskUpdateMock,
  workflowTransitionCountMock,
  planFileContent,
  archiveWorkflowFileMock,
  executeCLIAgentMock,
  isPlanReusable,
  recordTransitionMock,
  createNotificationMock,
  scheduleWorkflowRedispatchMock,
  overlapHeld,
  guardImplementOverlapMock,
  resetSingleton,
  WorkflowOrchestrator,
} from './workflow-orchestrator.replan.fixture';

describe('WorkflowOrchestrator — implementer plan-validity guard', () => {
  beforeEach(() => {
    resetSingleton();
    taskFindUniqueMock.mockClear();
    taskUpdateMock.mockClear();
    workflowTransitionCountMock.mockClear();
    workflowTransitionCountMock.mockImplementation(() => Promise.resolve(0));
    executeCLIAgentMock.mockClear();
    archiveWorkflowFileMock.mockClear();
    recordTransitionMock.mockClear();
    createNotificationMock.mockClear();
    scheduleWorkflowRedispatchMock.mockClear();
    planFileContent.current = null;
    isPlanReusable.current = false;
    overlapHeld.current = false;
    guardImplementOverlapMock.mockClear();
  });

  test('lightweight mode has no plan phase — the guard is skipped even with no plan.md', async () => {
    taskFindUniqueMock.mockImplementation(() =>
      Promise.resolve(
        makeTask({ workflowMode: 'lightweight', workflowModeOverride: 'lightweight' }),
      ),
    );
    planFileContent.current = null;
    isPlanReusable.current = false;

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(executeCLIAgentMock).toHaveBeenCalledTimes(1);
    expect(archiveWorkflowFileMock).not.toHaveBeenCalled();
    expect(result.status).toBe('verify_done');
  });

  test('a valid plan.md lets the implementer proceed without rolling back', async () => {
    taskFindUniqueMock.mockImplementation(() => Promise.resolve(makeTask()));
    planFileContent.current = '# Plan\n\nA fully fleshed out implementation plan.';
    isPlanReusable.current = true;

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(executeCLIAgentMock).toHaveBeenCalledTimes(1);
    expect(archiveWorkflowFileMock).not.toHaveBeenCalled();
    expect(result.status).toBe('verify_done');
  });

  test('missing plan.md below the replan cap archives it and rolls back to draft', async () => {
    taskFindUniqueMock.mockImplementation(() => Promise.resolve(makeTask()));
    planFileContent.current = null;
    isPlanReusable.current = false;
    workflowTransitionCountMock.mockImplementation(() => Promise.resolve(1));

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(result.success).toBe(true);
    expect(result.status).toBe('draft');
    expect(archiveWorkflowFileMock).toHaveBeenCalledTimes(1);
    expect(executeCLIAgentMock).not.toHaveBeenCalled();

    const draftUpdate = taskUpdateMock.mock.calls.find(
      (c) => (c[0] as { data: { workflowStatus?: string } }).data.workflowStatus === 'draft',
    );
    expect(draftUpdate).toBeDefined();

    const replanTransition = recordTransitionMock.mock.calls.find(
      (c) => (c[0] as { cause: string }).cause === 'plan_invalid_replan',
    );
    expect(replanTransition).toBeDefined();
  });

  test('missing plan.md below the replan cap schedules a redispatch to re-run the researcher', async () => {
    taskFindUniqueMock.mockImplementation(() => Promise.resolve(makeTask()));
    planFileContent.current = null;
    isPlanReusable.current = false;
    workflowTransitionCountMock.mockImplementation(() => Promise.resolve(1));

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(result.status).toBe('draft');
    expect(scheduleWorkflowRedispatchMock).toHaveBeenCalledTimes(1);
    expect(scheduleWorkflowRedispatchMock).toHaveBeenCalledWith(1, 'plan_invalid_replan', 'ja');
  });

  test('a log-polluted plan.md (present but not reusable) also rolls back to draft', async () => {
    taskFindUniqueMock.mockImplementation(() => Promise.resolve(makeTask()));
    planFileContent.current = '[System: thinking_tokens]';
    isPlanReusable.current = false;
    workflowTransitionCountMock.mockImplementation(() => Promise.resolve(0));

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(result.status).toBe('draft');
    expect(archiveWorkflowFileMock).toHaveBeenCalledTimes(1);
  });

  test('reaching the replan cap blocks the task instead of rolling back again', async () => {
    taskFindUniqueMock.mockImplementation(() => Promise.resolve(makeTask()));
    planFileContent.current = null;
    isPlanReusable.current = false;
    // MAX_PLAN_REPLANS is 3 — a clean count already at the cap trips the exhausted branch.
    workflowTransitionCountMock.mockImplementation(() => Promise.resolve(3));

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(result.success).toBe(false);
    expect(result.status).toBe('plan_approved');
    expect(result.error).toContain('打ち切り');
    expect(archiveWorkflowFileMock).not.toHaveBeenCalled();
    expect(executeCLIAgentMock).not.toHaveBeenCalled();

    const blockUpdate = taskUpdateMock.mock.calls.find(
      (c) => (c[0] as { data: { status?: string } }).data.status === 'blocked',
    );
    expect(blockUpdate).toBeDefined();

    const exhaustedTransition = recordTransitionMock.mock.calls.find(
      (c) => (c[0] as { cause: string }).cause === 'plan_invalid_replan_exhausted',
    );
    expect(exhaustedTransition).toBeDefined();

    // Notification is fired via a fire-and-forget dynamic import — flush microtasks.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(createNotificationMock).toHaveBeenCalled();

    // Acceptance criterion 2: at the cap the task stays blocked — no redispatch.
    expect(scheduleWorkflowRedispatchMock).not.toHaveBeenCalled();
  });

  test('an overlap-held task with an invalid plan.md rolls back immediately, without waiting on the hold (task 802 guard order)', async () => {
    taskFindUniqueMock.mockImplementation(() => Promise.resolve(makeTask()));
    planFileContent.current = null;
    isPlanReusable.current = false;
    workflowTransitionCountMock.mockImplementation(() => Promise.resolve(1));
    overlapHeld.current = true;

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(result.status).toBe('draft');
    const replanTransition = recordTransitionMock.mock.calls.find(
      (c) => (c[0] as { cause: string }).cause === 'plan_invalid_replan',
    );
    expect(replanTransition).toBeDefined();
    // guardPlanValidity short-circuited before the overlap guard ever ran.
    expect(guardImplementOverlapMock).not.toHaveBeenCalled();
  });

  test('an overlap-held task with a valid plan.md is still held (skipped) as before', async () => {
    taskFindUniqueMock.mockImplementation(() => Promise.resolve(makeTask()));
    planFileContent.current = '# Plan\n\nA fully fleshed out implementation plan.';
    isPlanReusable.current = true;
    overlapHeld.current = true;

    const orchestrator = WorkflowOrchestrator.getInstance();
    const result = await orchestrator.advanceWorkflow(1);

    expect(guardImplementOverlapMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'plan_approved', skipped: true });
    expect(executeCLIAgentMock).not.toHaveBeenCalled();
  });
});
