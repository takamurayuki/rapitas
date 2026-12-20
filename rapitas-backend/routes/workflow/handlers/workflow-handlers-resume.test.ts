/** 回答の保存・計画修正・枠待ち応答を実ハンドラで検証する。 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';
import {
  mockFindUnique,
  mockUpdate,
  mockFindFirstTransition,
  mockRecordTransition,
  mockPrisma,
  mockArchiveWorkflowFile,
  mockReadWorkflowFile,
  mockWriteWorkflowFile,
  mockResolveTaskWorkflowState,
  mockTriggerReExecutionAfterAnswer,
  mockTriggerRedispatchAfterResume,
  resetAnswerMocks,
} from './workflow-handlers-resume.test-helpers';
// Task 1537's decision hold reconciles the inbox against the DB and GitHub; stubbed so this file stays in-memory.
const decisionHeld = mock(async (_taskId: number, _checkExclusion: boolean) => false);
const decisionReconcile = mock(async (_taskId: number, _reason: string) => {});
mock.module('./workflow-handlers-resume-decision-hold', () => ({
  redispatchHeldByDecision: decisionHeld,
  reconcileDecisionsAfterAnswer: decisionReconcile,
}));

const { handleAnswerWorkflowQuestion } = await import('./workflow-handlers-resume');

beforeEach(resetAnswerMocks);

describe('handleAnswerWorkflowQuestion', () => {
  test.each([
    { source: 'operator', body: { resumeImplementer: true }, resume: true },
    { source: 'ui', body: { resumeImplementer: true }, resume: true },
    { source: 'operator', body: { resumeImplementer: 'true' }, resume: false },
    { source: 'ui', body: {}, resume: false },
  ])(
    'HTTP 回答元と再開指定に応じて実際の振り分けを適用する (%j)',
    async ({ source, body, resume }) => {
      const task = { id: 503, workflowStatus: 'awaiting_question', updatedAt: new Date() };
      mockFindUnique.mockResolvedValue(task);
      mockResolveTaskWorkflowState.mockResolvedValue(task);
      mockFindFirstTransition.mockResolvedValue({
        id: 1,
        cause: 'file_saved:question',
        fromStatus: 'in_progress',
        metadata: { previousStatus: 'in_progress' },
      });
      mockReadWorkflowFile.mockResolvedValue(
        '```json:options\n' +
          JSON.stringify({
            questions: [
              {
                id: 'Q1',
                summary: '実装方針の確認',
                options: [{ key: 'A', label: '旧形式の改訂指定', planRevision: true }],
              },
            ],
          }) +
          '\n```',
      );
      const result = await handleAnswerWorkflowQuestion({
        params: { taskId: '503' },
        body: {
          answer: '選択しました',
          selections: [{ questionId: 'Q1', selectedKey: 'A' }],
          ...body,
        },
        set: {},
        headers: { 'x-rapitas-source': source },
      });

      if (resume) {
        expect(result).toMatchObject({
          resolvedKind: 'execution_continuation',
          toStatus: 'in_progress',
        });
        expect(mockRecordTransition).toHaveBeenCalledWith(
          expect.objectContaining({
            cause: 'question_resolved',
            actor: 'user',
            metadata: expect.objectContaining({
              routing: 'resume',
              routingReason: 'operator_resume_implementer',
              sourceLabel: source === 'operator' ? 'オペレーター代理回答' : 'ユーザー選択',
            }),
          }),
        );
        expect(mockTriggerRedispatchAfterResume).toHaveBeenCalledTimes(1);
        expect(mockTriggerReExecutionAfterAnswer).not.toHaveBeenCalled();
        expect(mockPrisma.workflowTransition.create).not.toHaveBeenCalled();
        expect(mockWriteWorkflowFile).toHaveBeenCalledTimes(1);
        expect(mockWriteWorkflowFile).toHaveBeenCalledWith(
          503,
          'question',
          expect.stringContaining('## 回答\n選択しました'),
        );
      } else {
        expect(result).toMatchObject({ resolvedKind: 'plan_revision', toStatus: 'research_done' });
        expect(mockTriggerReExecutionAfterAnswer).toHaveBeenCalledTimes(1);
        expect(mockTriggerRedispatchAfterResume).not.toHaveBeenCalled();
      }
      expect(mockArchiveWorkflowFile).not.toHaveBeenCalled();
    },
  );

  test.each(['started', 'waiting_slot'] as const)(
    '計画修正回答の %s を保存後の応答へ反映する',
    async (result) => {
      mockFindFirstTransition.mockResolvedValue({
        id: 1,
        cause: 'file_saved:question',
        fromStatus: 'in_progress',
        metadata: { previousStatus: 'in_progress' },
      });
      mockFindUnique.mockResolvedValue({
        id: 503,
        workflowStatus: 'awaiting_question',
        updatedAt: new Date(),
      });
      mockReadWorkflowFile.mockResolvedValue(
        '```json:options\n' +
          JSON.stringify({
            questions: [
              {
                id: 'Q1',
                summary: '計画修正',
                options: [
                  { key: 'A', label: '計画修正', consequence: '計画へ反映', planRevision: true },
                ],
              },
            ],
          }) +
          '\n```',
      );
      mockTriggerReExecutionAfterAnswer.mockResolvedValue(result);
      const response = await handleAnswerWorkflowQuestion({
        params: { taskId: '503' },
        body: { answer: '計画を修正する', selections: [{ questionId: 'Q1', selectedKey: 'A' }] },
        set: {},
        headers: { 'x-rapitas-source': 'ui' },
      });
      expect(response).toMatchObject({
        ok: true,
        resolvedKind: 'plan_revision',
        toStatus: 'research_done',
      });
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ workflowStatus: 'research_done' }),
        }),
      );
      expect(mockPrisma.workflowTransition.create).toHaveBeenCalled();
      if (result === 'waiting_slot')
        expect(response).toMatchObject({
          waitingForSlot: true,
          message: expect.stringContaining('待機中'),
        });
      else expect(response).not.toHaveProperty('waitingForSlot');
    },
  );
  describe('仕様質問への回答は発行元を要求する', () => {
    test('ヘッダ無しの呼び出しは拒否され、侵害として記録される', async () => {
      const set: { status?: number } = {};
      await expect(
        handleAnswerWorkflowQuestion({
          params: { taskId: '662' },
          body: { answer: 'UI追加なしで完了とする' },
          set,
        }),
      ).rejects.toThrow('X-Rapitas-Source');
      expect(set.status).toBe(400);
      expect(mockUpdate).not.toHaveBeenCalled();
      const call = mockRecordTransition.mock.calls[0]?.[0] as {
        cause: string;
        toStatus: string;
        invariantViolation?: boolean;
      };
      expect(call.cause).toBe('spec_answer_blocked');
      expect(call.invariantViolation).toBe(true);
      // The answer handlers find the pending question as the latest row that moved the task to
      // awaiting_question. A refused attempt recorded with that status hid the real pause, and the
      // next answer was applied as a plain resume: task 1938 left its mock question with no mock.
      expect(call.toStatus).not.toBe('awaiting_question');
    });
    test('未知の発行元も拒否される', async () => {
      const set: { status?: number } = {};
      await expect(
        handleAnswerWorkflowQuestion({
          params: { taskId: '662' },
          body: { answer: 'x', resumeImplementer: true },
          set,
          headers: { 'x-rapitas-source': 'agent' },
        }),
      ).rejects.toThrow('X-Rapitas-Source');
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockTriggerRedispatchAfterResume).not.toHaveBeenCalled();
      expect(mockTriggerReExecutionAfterAnswer).not.toHaveBeenCalled();
    });
    test('オペレーター代理回答はその旨が記録される', async () => {
      mockFindUnique.mockResolvedValue({
        id: 662,
        description: '元の説明',
        goals: '[]',
        workflowStatus: 'awaiting_question',
        status: 'todo',
      });
      await handleAnswerWorkflowQuestion({
        params: { taskId: '662' },
        body: { answer: 'UIを追加する' },
        set: {},
        headers: { 'x-rapitas-source': 'operator' },
      });
      const data = mockUpdate.mock.calls[0]?.[0] as { data: { description: string } };
      expect(data.data.description).toContain('オペレーター代理回答');
      expect(data.data.description).not.toContain('ユーザー選択');
    });
  });
});
test('the actual answer handler holds lifecycle ownership until its persistence finishes', async () => {
  const { withTaskLifecycleLock } = await import('../../../services/workflow/task-lifecycle-lock');
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  mockFindUnique.mockResolvedValue({
    id: 503,
    description: '',
    goals: '[]',
    workflowStatus: 'awaiting_question',
    status: 'blocked',
  });
  mockUpdate.mockImplementationOnce(async () => {
    entered();
    await gate;
    return {};
  });
  const answer = handleAnswerWorkflowQuestion({
    params: { taskId: '503' },
    body: { answer: 'Resume design review' },
    set: {},
    headers: { 'x-rapitas-source': 'operator' },
  });
  let decisionEntered = false;
  let decision: Promise<void> | undefined;
  try {
    await started;
    decision = withTaskLifecycleLock(503, async () => {
      decisionEntered = true;
    });
    await withTaskLifecycleLock(504, async () => {});
    expect(decisionEntered).toBe(false);
    expect(mockRecordTransition).not.toHaveBeenCalled();
  } finally {
    release();
    await answer;
    await decision;
  }
  expect(decisionEntered).toBe(true);
  expect(mockRecordTransition).toHaveBeenCalledWith(
    expect.objectContaining({ cause: 'intake_question_answered' }),
  );
});
