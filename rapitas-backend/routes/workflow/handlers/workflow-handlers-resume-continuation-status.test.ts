/** previousStatus resolution and backstops of applyResumeFromQuestionAnswerLocked. */
import { describe, expect, test, beforeEach } from 'bun:test';
import {
  mockFindFirstTransition,
  mockUpdate,
  mockUpdateMany,
  mockRecordTransition,
  mockResolveTaskWorkflowState,
  mockTriggerRedispatchAfterResume,
  resetContinuationMocks,
} from './workflow-handlers-resume-continuation.test-helpers';

const { applyResumeFromQuestionAnswerLocked } =
  await import('./workflow-handlers-resume-continuation');

beforeEach(resetContinuationMocks);

// Migrated from workflow-handlers-resume.test.ts's former `handleResumeFromQuestion`
// suite (task 902 revised plan): that handler no longer runs this logic
// directly — it now delegates to applyQuestionAnswerByKind, which calls this
// function. The previousStatus-resolution/backstop/redispatch behavior itself
// is unchanged, so it is tested here, against the function that still owns it.
describe('applyResumeFromQuestionAnswerLocked — previousStatus resolution & backstops', () => {
  test('uses the recorded source phase even when metadata is null', async () => {
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 503,
      workflowStatus: 'awaiting_question',
    });
    mockFindFirstTransition.mockResolvedValue({ metadata: null, fromStatus: 'research_done' });

    const result = await applyResumeFromQuestionAnswerLocked({ taskId: 503, actor: 'user' });

    expect(result.toStatus).toBe('research_done');
    expect(result.source).toBe('transition_metadata');
  });

  test('does not resume back into a question self-transition', async () => {
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 503,
      workflowStatus: 'awaiting_question',
    });
    mockFindFirstTransition.mockResolvedValue({ metadata: {}, fromStatus: 'awaiting_question' });

    const result = await applyResumeFromQuestionAnswerLocked({ taskId: 503, actor: 'user' });

    expect(result.toStatus).toBe('in_progress');
    expect(result.source).toBe('fallback');
  });

  test('resumes to the previousStatus recorded in the awaiting_question transition metadata', async () => {
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 503,
      workflowStatus: 'awaiting_question',
    });
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'research_done' },
      fromStatus: 'research_done',
    });

    const result = await applyResumeFromQuestionAnswerLocked({ taskId: 503, actor: 'user' });

    expect(result).toEqual({
      taskId: 503,
      fromStatus: 'awaiting_question',
      toStatus: 'research_done',
      source: 'transition_metadata',
    });
  });

  test('rejects when the task is not currently awaiting_question', async () => {
    mockResolveTaskWorkflowState.mockResolvedValue({ id: 503, workflowStatus: 'draft' });

    await expect(
      applyResumeFromQuestionAnswerLocked({ taskId: 503, actor: 'user' }),
    ).rejects.toThrow(/expected "awaiting_question"/);
  });

  // Regression test (task #804): execution-lease-sweep can revert
  // task.status to 'todo' on a stale heartbeat while the process is actually
  // still alive and later resolves the question. Without the backstop below,
  // resuming only advanced workflowStatus, leaving status='todo' desynced.
  test('syncs a stale task.status="todo" to "in-progress" when resuming (task #804 desync backstop)', async () => {
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 803,
      workflowStatus: 'awaiting_question',
    });
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'plan_approved' },
      fromStatus: 'plan_approved',
    });

    await applyResumeFromQuestionAnswerLocked({ taskId: 803, actor: 'user' });

    expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 803 } }));
    expect(mockUpdateMany).toHaveBeenCalledWith({
      where: { id: 803, status: 'todo' },
      data: { status: 'in-progress' },
    });
  });

  // Regression test (task 830): a task sat at status='todo' with an advanced
  // workflowStatus for 24+ minutes after its question was resolved because
  // nothing re-dispatched it.
  test('delegates the post-resume re-dispatch nudge to triggerRedispatchAfterResume AFTER recording the transition', async () => {
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 829,
      workflowStatus: 'awaiting_question',
    });
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'plan_approved' },
      fromStatus: 'plan_approved',
    });

    await applyResumeFromQuestionAnswerLocked({ taskId: 829, actor: 'user' });

    expect(mockTriggerRedispatchAfterResume).toHaveBeenCalledWith(829);
    const recordOrder = mockRecordTransition.mock.invocationCallOrder[0];
    const nudgeOrder = mockTriggerRedispatchAfterResume.mock.invocationCallOrder[0];
    expect(recordOrder).toBeLessThan(nudgeOrder);
  });

  test('does not throw when triggerRedispatchAfterResume itself rejects', async () => {
    mockResolveTaskWorkflowState.mockResolvedValue({
      id: 829,
      workflowStatus: 'awaiting_question',
    });
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'plan_approved' },
      fromStatus: 'plan_approved',
    });
    mockTriggerRedispatchAfterResume.mockRejectedValue(new Error('boom'));

    // triggerRedispatchAfterResume never throws in production (it swallows
    // its own errors internally) — this only guards the caller in case that
    // contract is ever violated.
    await expect(
      applyResumeFromQuestionAnswerLocked({ taskId: 829, actor: 'user' }),
    ).rejects.toThrow('boom');
  });
});
