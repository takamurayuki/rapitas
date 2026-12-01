/** resume-from-question entry points: delegation and HTTP error mapping (task 902). */
import { describe, expect, test, beforeEach } from 'bun:test';
import {
  mockApplyQuestionAnswerByKind,
  resetContinuationMocks,
} from './workflow-handlers-resume-continuation.test-helpers';

const { applyResumeFromQuestionAnswer, handleResumeFromQuestion } =
  await import('./workflow-handlers-resume-continuation');
const { NotFoundError, ValidationError, ConflictError } =
  await import('../../../middleware/error-handler');

beforeEach(resetContinuationMocks);

// task 902 (revised plan): resume-from-question no longer runs its own
// independent previousStatus logic — it delegates to applyQuestionAnswerByKind,
// the same kind-based routing/guards answer-question uses.
describe('applyResumeFromQuestionAnswer — delegates to applyQuestionAnswerByKind', () => {
  test('forwards taskId/actor/extraMetadata with no answer body', async () => {
    await applyResumeFromQuestionAnswer({ taskId: 42, actor: 'user' });

    expect(mockApplyQuestionAnswerByKind).toHaveBeenCalledWith({
      taskId: 42,
      actor: 'user',
      extraMetadata: undefined,
    });
  });

  test('propagates a ValidationError (spec_change with no answer) unchanged', async () => {
    mockApplyQuestionAnswerByKind.mockRejectedValue(
      new ValidationError('仕様変更(spec_change)です。回答本文なしでは処理できません。'),
    );

    await expect(applyResumeFromQuestionAnswer({ taskId: 42, actor: 'user' })).rejects.toThrow(
      '回答本文なしでは処理できません',
    );
  });

  // task 933: this endpoint's historical shape never forwards `selections`, so
  // even a question.md option flagged `planRevision:true` cannot be routed to
  // a plan revision through this path — applyQuestionAnswerByKind's own
  // planRevision routing (workflow-handlers-resume-dispatch.test.ts) requires
  // `selections` to find a match, and this call never supplies any.
  test('never forwards selections — a planRevision option can never route through this legacy entry point', async () => {
    await applyResumeFromQuestionAnswer({ taskId: 42, actor: 'user' });

    const call = mockApplyQuestionAnswerByKind.mock.calls[0][0] as { selections?: unknown };
    expect(call.selections).toBeUndefined();
  });
});

describe('handleResumeFromQuestion — HTTP entry point (task 902 revised plan)', () => {
  test('rejects an invalid taskId', async () => {
    const set: { status?: number } = {};
    await expect(handleResumeFromQuestion({ params: { taskId: 'abc' }, set })).rejects.toThrow(
      'Invalid taskId',
    );
    expect(set.status).toBe(400);
    expect(mockApplyQuestionAnswerByKind).not.toHaveBeenCalled();
  });

  test('returns ok/toStatus/resolvedKind on success', async () => {
    mockApplyQuestionAnswerByKind.mockResolvedValue({
      taskId: 42,
      ok: true,
      toStatus: 'verify_done',
      kind: 'completion_confirmation',
    });

    const result = await handleResumeFromQuestion({ params: { taskId: '42' }, set: {} });

    expect(result).toEqual({
      taskId: 42,
      ok: true,
      toStatus: 'verify_done',
      resolvedKind: 'completion_confirmation',
    });
  });

  test('maps NotFoundError to 404', async () => {
    mockApplyQuestionAnswerByKind.mockRejectedValue(new NotFoundError('Task not found'));
    const set: { status?: number } = {};

    await expect(handleResumeFromQuestion({ params: { taskId: '42' }, set })).rejects.toThrow(
      'Task not found',
    );
    expect(set.status).toBe(404);
  });

  test('maps ValidationError (spec_change with no answer) to 400', async () => {
    mockApplyQuestionAnswerByKind.mockRejectedValue(
      new ValidationError('回答本文なしでは処理できません'),
    );
    const set: { status?: number } = {};

    await expect(handleResumeFromQuestion({ params: { taskId: '42' }, set })).rejects.toThrow(
      '回答本文なしでは処理できません',
    );
    expect(set.status).toBe(400);
  });

  test('maps ConflictError (task_stopping/question_outdated/question_already_answered) to 409', async () => {
    mockApplyQuestionAnswerByKind.mockRejectedValue(
      new ConflictError('この質問は既に回答済みです', 'question_already_answered'),
    );
    const set: { status?: number } = {};

    await expect(handleResumeFromQuestion({ params: { taskId: '42' }, set })).rejects.toThrow(
      'この質問は既に回答済みです',
    );
    expect(set.status).toBe(409);
  });
});
