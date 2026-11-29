/**
 * workflow-handlers-resume-continuation.test
 *
 * Covers applyResumeFromQuestionAnswerLocked's task-902 additions: the
 * `answer` audit-trail append (never archives) and the `recheckCompletionGate`
 * metadata marker; and (revised plan) applyResumeFromQuestionAnswer /
 * handleResumeFromQuestion delegating to applyQuestionAnswerByKind so
 * `resume-from-question` shares the same kind-based routing and
 * competing-answer guards as `answer-question`.
 */
import { describe, expect, test, beforeEach } from 'bun:test';
import {
  mockFindFirstTransition,
  mockUpdate,
  mockRecordTransition,
  mockReadWorkflowFile,
  mockWriteWorkflowFile,
  mockTriggerRedispatchAfterResume,
  resetContinuationMocks,
} from './workflow-handlers-resume-continuation.test-helpers';

<<<<<<< HEAD
// Task 1537's decision hold reconciles the inbox against the DB and GitHub; stubbed so this file stays in-memory.
const decisionHeld = mock(async (_taskId: number, _checkExclusion: boolean) => false);
const decisionReconcile = mock(async (_taskId: number, _reason: string) => {});
mock.module('./workflow-handlers-resume-decision-hold', () => ({
  redispatchHeldByDecision: decisionHeld,
  reconcileDecisionsAfterAnswer: decisionReconcile,
}));

mock.module('../../../middleware/error-handler', () => ({
  ValidationError: class ValidationError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'ValidationError';
    }
  },
  NotFoundError: class NotFoundError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'NotFoundError';
    }
  },
  ConflictError: class ConflictError extends Error {
    code?: string;
    constructor(msg: string, code?: string) {
      super(msg);
      this.name = 'ConflictError';
      this.code = code;
    }
  },
}));
=======
const { applyResumeFromQuestionAnswerLocked } =
  await import('./workflow-handlers-resume-continuation');
>>>>>>> origin/develop

beforeEach(resetContinuationMocks);

describe('applyResumeFromQuestionAnswerLocked — answer append (task 902)', () => {
  test('回答を追記し、復帰先と振り分け理由を同じ遷移に記録する', async () => {
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'in_progress' },
      fromStatus: 'in_progress',
    });
    mockReadWorkflowFile.mockResolvedValue('# 質問\n進めてよいか');

    await applyResumeFromQuestionAnswerLocked({
      taskId: 1,
      actor: 'user',
      answer: '進めてください',
      extraMetadata: { routing: 'resume', routingReason: 'operator_resume_implementer' },
    });

    expect(mockWriteWorkflowFile).toHaveBeenCalledWith(
      1,
      'question',
      expect.stringContaining('進めてください'),
    );
    expect(mockWriteWorkflowFile).toHaveBeenCalledTimes(1);
    const written = mockWriteWorkflowFile.mock.calls[0][2];
    expect(written).toContain('# 質問\n進めてよいか');
    expect(written).toContain('## 回答');
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'user',
        cause: 'question_resolved',
        toStatus: 'in_progress',
        metadata: expect.objectContaining({
          routing: 'resume',
          routingReason: 'operator_resume_implementer',
        }),
      }),
    );
    expect(mockTriggerRedispatchAfterResume).toHaveBeenCalledTimes(1);
  });

  test('状態の復帰が失敗すると回答追記後の遷移記録と再配車を行わない', async () => {
    mockReadWorkflowFile.mockResolvedValue('# 質問');
    mockUpdate.mockRejectedValueOnce(new Error('状態更新の失敗'));

    await expect(
      applyResumeFromQuestionAnswerLocked({ taskId: 1, actor: 'user', answer: '続けてください' }),
    ).rejects.toThrow('状態更新の失敗');
    expect(mockWriteWorkflowFile).toHaveBeenCalledTimes(1);
    expect(mockRecordTransition).not.toHaveBeenCalled();
    expect(mockTriggerRedispatchAfterResume).not.toHaveBeenCalled();
  });

  test('skips the append when question.md content is missing', async () => {
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'in_progress' },
      fromStatus: 'in_progress',
    });
    mockReadWorkflowFile.mockResolvedValue(null);

    await applyResumeFromQuestionAnswerLocked({ taskId: 1, actor: 'user', answer: '回答' });

    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
  });

  test('leaves question.md untouched when no answer is provided (existing callers keep current behavior)', async () => {
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'in_progress' },
      fromStatus: 'in_progress',
    });

    await applyResumeFromQuestionAnswerLocked({ taskId: 1, actor: 'system' });

    expect(mockReadWorkflowFile).not.toHaveBeenCalled();
    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
  });
});

describe('applyResumeFromQuestionAnswerLocked — recheckCompletionGate metadata marker (task 902)', () => {
  test('records recheckCompletionGate=true in the transition metadata when set', async () => {
    mockFindFirstTransition.mockResolvedValue({
      metadata: JSON.stringify({ previousStatus: 'verify_done' }),
      fromStatus: 'in_progress',
    });

    await applyResumeFromQuestionAnswerLocked({
      taskId: 1,
      actor: 'user',
      answer: '完了で問題ありません',
      recheckCompletionGate: true,
    });

    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        toStatus: 'verify_done',
        metadata: expect.objectContaining({ recheckCompletionGate: true }),
      }),
    );
  });

  test('omits recheckCompletionGate from metadata when false/absent', async () => {
    mockFindFirstTransition.mockResolvedValue({
      metadata: { previousStatus: 'in_progress' },
      fromStatus: 'in_progress',
    });

    await applyResumeFromQuestionAnswerLocked({ taskId: 1, actor: 'user', answer: '続行' });

    const call = mockRecordTransition.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(call.metadata).not.toHaveProperty('recheckCompletionGate');
  });
});
