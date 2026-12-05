/** intake 回答（draft への戻し）を実ハンドラで検証する。 */
import { describe, expect, test, beforeEach } from 'bun:test';
import {
  mockFindUnique,
  mockUpdate,
  mockRecordTransition,
  mockArchiveWorkflowFile,
  mockReadWorkflowFile,
  mockWriteWorkflowFile,
  mockTriggerReExecutionAfterAnswer,
  resetAnswerMocks,
} from './workflow-handlers-resume.test-helpers';

const { handleAnswerWorkflowQuestion } = await import('./workflow-handlers-resume');

beforeEach(resetAnswerMocks);

describe('handleAnswerWorkflowQuestion — intake answer', () => {
  test('resets workflowStatus to draft and does NOT touch task.status when not blocked', async () => {
    mockFindUnique.mockResolvedValue({
      id: 503,
      description: '既存の説明',
      goals: '[]',
      workflowStatus: 'awaiting_question',
      status: 'todo',
    });
    const result = await handleAnswerWorkflowQuestion({
      params: { taskId: '503' },
      body: { answer: '追跡者数はアクティブな情報源(source)の数を指します' },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(result).toEqual({
      taskId: 503,
      ok: true,
      toStatus: 'draft',
      resolvedKind: 'spec_change',
    });
    const updateArgs = mockUpdate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(updateArgs.data.workflowStatus).toBe('draft');
    expect(updateArgs.data.status).toBeUndefined();
  });
  test('clears a stale task.status="blocked" back to "todo" so the scheduler can re-dispatch', async () => {
    mockFindUnique.mockResolvedValue({
      id: 503,
      description: '既存の説明',
      goals: '[]',
      workflowStatus: 'awaiting_question',
      status: 'blocked',
    });
    await handleAnswerWorkflowQuestion({
      params: { taskId: '503' },
      body: { answer: '選択肢Aで進めてください' },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    const updateArgs = mockUpdate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(updateArgs.data.workflowStatus).toBe('draft');
    expect(updateArgs.data.status).toBe('todo');
  });
  test('archives question.md and records an intake_question_answered transition', async () => {
    mockFindUnique.mockResolvedValue({
      id: 7,
      description: null,
      goals: null,
      workflowStatus: 'awaiting_question',
      status: 'blocked',
    });
    await handleAnswerWorkflowQuestion({
      params: { taskId: '7' },
      body: { answer: '回答内容' },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(mockArchiveWorkflowFile).toHaveBeenCalledWith(7, 'question');
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 7, toStatus: 'draft', cause: 'intake_question_answered' }),
    );
  });
  test('appends the answer to question.md content BEFORE archiving (audit trail)', async () => {
    mockFindUnique.mockResolvedValue({
      id: 8,
      description: null,
      goals: null,
      workflowStatus: 'awaiting_question',
      status: 'todo',
    });
    mockReadWorkflowFile.mockResolvedValue('# 質問\n選択肢Aか選択肢Bか');
    await handleAnswerWorkflowQuestion({
      params: { taskId: '8' },
      body: { answer: '選択: Aで進める' },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(mockReadWorkflowFile).toHaveBeenCalledWith(8, 'question');
    expect(mockWriteWorkflowFile).toHaveBeenCalledWith(
      8,
      'question',
      expect.stringContaining('選択: Aで進める'),
    );
    const writtenContent = mockWriteWorkflowFile.mock.calls[0][2] as string;
    expect(writtenContent).toContain('# 質問\n選択肢Aか選択肢Bか');
    expect(writtenContent).toContain('## 回答（ユーザー選択）');
    const writeOrder = mockWriteWorkflowFile.mock.invocationCallOrder[0];
    const archiveOrder = mockArchiveWorkflowFile.mock.invocationCallOrder[0];
    expect(writeOrder).toBeLessThan(archiveOrder);
  });
  test('skips the append when question.md content is missing (nothing to append to)', async () => {
    mockFindUnique.mockResolvedValue({
      id: 9,
      description: null,
      goals: null,
      workflowStatus: 'awaiting_question',
      status: 'todo',
    });
    mockReadWorkflowFile.mockResolvedValue(null);
    await handleAnswerWorkflowQuestion({
      params: { taskId: '9' },
      body: { answer: '回答' },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
    expect(mockArchiveWorkflowFile).toHaveBeenCalledWith(9, 'question');
  });
  test('records a structured-answer selections payload in transition metadata', async () => {
    mockFindUnique.mockResolvedValue({
      id: 10,
      description: null,
      goals: null,
      workflowStatus: 'awaiting_question',
      status: 'todo',
    });
    await handleAnswerWorkflowQuestion({
      params: { taskId: '10' },
      body: {
        answer: '## Q1: ゴール\n選択: 品質を優先する（影響: テストを手厚くする）',
        selections: [{ questionId: 'Q1', selectedKey: 'B' }],
      },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 10,
        metadata: {
          selections: [{ questionId: 'Q1', selectedKey: 'B' }],
          kind: 'spec_change',
          sourceLabel: 'ユーザー選択',
        },
      }),
    );
  });
  // Task 1603: answer records tell a proxy answer from a person's by this label.
  test.each([
    ['operator', 'オペレーター代理回答'],
    ['ui', 'ユーザー選択'],
  ])('keeps who answered (x-rapitas-source %s) on intake_question_answered', async (src, label) => {
    mockFindUnique.mockResolvedValue({
      id: 12,
      description: null,
      goals: null,
      workflowStatus: 'awaiting_question',
      status: 'todo',
    });
    await handleAnswerWorkflowQuestion({
      params: { taskId: '12' },
      body: { answer: '目的は速さ' },
      set: {},
      headers: { 'x-rapitas-source': src },
    });
    expect(mockRecordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'intake_question_answered',
        metadata: expect.objectContaining({ sourceLabel: label }),
      }),
    );
  });
  // NOTE: Replaced "ignores a malformed selections payload" (task 559, when
  // selections were audit-only). Selections now decide the criteria rewrite and
  // plan-revision routing, and the silent drop made 1552/1560 answer "adopt"
  // without adopting (2026-11-26), so an unreadable shape is refused.
  test('refuses an unreadable selections payload instead of answering without it', async () => {
    mockFindUnique.mockResolvedValue({
      id: 11,
      description: null,
      goals: null,
      workflowStatus: 'awaiting_question',
      status: 'todo',
    });
    const set: { status?: number } = {};
    for (const selections of ['not-an-array', { criteria: 'adopt' }]) {
      await expect(
        handleAnswerWorkflowQuestion({
          params: { taskId: '11' },
          body: { answer: '回答', selections },
          set,
          headers: { 'x-rapitas-source': 'ui' },
        }),
      ).rejects.toThrow('selections must be an array');
      expect(set.status).toBe(400);
    }
    expect(mockRecordTransition).not.toHaveBeenCalled();
  });
  test('delegates the post-answer auto re-run to triggerReExecutionAfterAnswer', async () => {
    mockFindUnique.mockResolvedValue({
      id: 512,
      description: '既存の説明',
      goals: '[]',
      workflowStatus: 'awaiting_question',
      status: 'blocked',
    });
    const result = await handleAnswerWorkflowQuestion({
      params: { taskId: '512' },
      body: { answer: 'A: 本格ログインを必須にする' },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(mockTriggerReExecutionAfterAnswer).toHaveBeenCalledWith(512);
    expect(result).toEqual({
      taskId: 512,
      ok: true,
      toStatus: 'draft',
      resolvedKind: 'spec_change',
    });
  });
  test('does not throw when triggerReExecutionAfterAnswer itself rejects', async () => {
    mockFindUnique.mockResolvedValue({
      id: 512,
      description: null,
      goals: null,
      workflowStatus: 'awaiting_question',
      status: 'blocked',
    });
    mockTriggerReExecutionAfterAnswer.mockRejectedValue(new Error('boom'));
    await expect(
      handleAnswerWorkflowQuestion({
        params: { taskId: '512' },
        body: { answer: '回答' },
        set: {},
        headers: { 'x-rapitas-source': 'ui' },
      }),
    ).rejects.toThrow('boom');
  });
  test('rejects an invalid taskId', async () => {
    const set: { status?: number } = {};
    await expect(
      handleAnswerWorkflowQuestion({ params: { taskId: 'abc' }, body: { answer: 'x' }, set }),
    ).rejects.toThrow('Invalid taskId');
    expect(set.status).toBe(400);
  });
  test('rejects a missing/blank answer', async () => {
    const set: { status?: number } = {};
    await expect(
      handleAnswerWorkflowQuestion({
        params: { taskId: '1' },
        body: { answer: '   ' },
        set,
        headers: { 'x-rapitas-source': 'ui' },
      }),
    ).rejects.toThrow('answer is required');
    expect(set.status).toBe(400);
  });
  test('throws NotFoundError when the task does not exist', async () => {
    mockFindUnique.mockResolvedValue(null);
    const set: { status?: number } = {};
    await expect(
      handleAnswerWorkflowQuestion({
        params: { taskId: '999' },
        body: { answer: 'x' },
        set,
        headers: { 'x-rapitas-source': 'ui' },
      }),
    ).rejects.toThrow('Task not found');
    expect(set.status).toBe(404);
  });
  test('回答時に plan.md もアーカイブして計画を再生成させる', async () => {
    mockFindUnique.mockResolvedValue({
      id: 662,
      description: '元の説明',
      goals: '[]',
      workflowStatus: 'awaiting_question',
      status: 'todo',
    });
    await handleAnswerWorkflowQuestion({
      params: { taskId: '662' },
      body: { answer: 'UIカードを追加する' },
      set: {},
      headers: { 'x-rapitas-source': 'operator' },
    });
    const archived = mockArchiveWorkflowFile.mock.calls.map((c) => c[1]);
    expect(archived).toContain('question');
    expect(archived).toContain('plan');
  });
});
