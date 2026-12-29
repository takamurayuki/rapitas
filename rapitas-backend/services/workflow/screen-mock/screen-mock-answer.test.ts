/**
 * screen-mock-answer.test
 *
 * A person's answer to the screen-mock question (#1913), through the existing
 * entry applyQuestionAnswerByKind (the HTTP answer-question route): a chosen
 * mock is kept and the task resumes; 「どれも違う」 with a reason raises the next
 * round and keeps the earlier one. Boundary-table rows 4, 5, 6 and the order
 * after an earlier question.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let pause: Row | null = null;
let failChosenWrite = false;
const recorded: { cause: string; toStatus: string; metadata: Row }[] = [];
const updateMany = mock(async (_a: unknown) => ({ count: 1 }));
mock.module('../../../config', () => ({
  prisma: {
    workflowTransition: {
      // The chosen-mock lookup (by cause) finds nothing; the pause lookup finds the pause.
      findFirst: async (a: { where: { cause?: string } }) => {
        if (a.where.cause) return null;
        // Once a round was saved, the newest saved round is the pause.
        const last = [...recorded].reverse().find((r) => r.toStatus === 'awaiting_question');
        return last
          ? { id: 90, cause: last.cause, metadata: JSON.stringify(last.metadata) }
          : pause;
      },
      create: async (a: { data: { cause: string; toStatus: string; metadata: string } }) => {
        if (failChosenWrite && a.data.cause === 'screen_mock_chosen')
          throw new Error('write failed');
        recorded.push({
          cause: a.data.cause,
          toStatus: a.data.toStatus,
          metadata: JSON.parse(a.data.metadata),
        });
        return {};
      },
    },
    task: {
      updateMany,
      findUnique: async () => ({
        id: 1913,
        title: '画面を変える',
        description: '説明',
        acceptanceCriteria: ['条件1'],
        workflowStatus: 'awaiting_question',
        updatedAt: new Date(),
      }),
    },
  },
  createLogger: () => noopLogger,
}));
mock.module('../../../config/logger', () => ({ createLogger: () => noopLogger }));
let research: string | null = null;
const written: string[] = [];
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async () => research,
  writeWorkflowFile: async (_id: number, _t: string, body: string) => void written.push(body),
}));
mock.module('../../../middleware/error-handler', () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'ValidationError';
    }
  },
  ConflictError: class ConflictError extends Error {},
}));
mock.module('../publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
const resume = mock(async (_p: unknown) => ({
  taskId: 1913,
  fromStatus: 'awaiting_question',
  toStatus: 'research_done',
  source: 'transition_metadata',
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-continuation', () => ({
  applyResumeFromQuestionAnswerLocked: resume,
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume', () => ({
  applyIntakeQuestionAnswerLocked: async () => ({ taskId: 1913, ok: true, toStatus: 'draft' }),
}));
mock.module('../research-criteria-review', () => ({
  applyCriteriaReviewSelection: async () => true,
}));
mock.module('../task-fit/file-split/research-file-fit-answer', () => ({
  applyPendingResearchFileFit: async () => false,
}));
mock.module('../transition-recorder', () => ({
  recordTransition: async (i: { cause: string; toStatus: string; metadata: Row }) =>
    void recorded.push({ cause: i.cause, toStatus: i.toStatus, metadata: i.metadata }),
}));
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
const prompts: string[] = [];
const sendAIMessage = mock(async (o: { messages: { content: string }[] }) => {
  prompts.push(o.messages[0].content);
  const n = prompts.length;
  return {
    content:
      '```json screen-mock\n' +
      JSON.stringify({
        summary: `作り直し${n}`,
        html: `<!doctype html><html><body><p>new${n}</p></body></html>`,
      }) +
      '\n```',
  };
});
// NOTE: The usage-context call (#2285) is answered apart so it shifts no call number below;
// screen-mock-usage-context.test.ts covers it.
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: (o: { messages: { content: string }[] }) =>
    o.messages[0].content.includes('```json usage-context')
      ? Promise.resolve({ content: '' })
      : sendAIMessage(o),
}));

const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const round1Mocks = [1, 2, 3].map((n) => ({
  id: `mock-${n}`,
  summary: `案${n}の狙い`,
  html: `<!doctype html><html><body><p>old${n}</p></body></html>`,
}));
const mockPause = (over: Row = {}) => ({
  id: 77,
  cause: 'screen_mock_question',
  fromStatus: 'research_done',
  metadata: JSON.stringify({
    previousStatus: 'research_done',
    kind: 'execution_continuation',
    round: 1,
    state: 'ready',
    questionId: 'screen-mock-r1',
    mocks: round1Mocks,
    rejections: [],
    ...over,
  }),
});
const answer = (key: string, text = '回答', extra: Row = {}) =>
  applyQuestionAnswerByKind({
    taskId: 1913,
    actor: 'user',
    answer: text,
    sourceLabel: 'ユーザー選択',
    selections: [{ questionId: 'screen-mock-r1', selectedKey: key }],
    ...extra,
  });
const mockRows = () => recorded.filter((r) => r.cause === 'screen_mock_question');

beforeEach(() => {
  pause = mockPause();
  failChosenWrite = false;
  research = null;
  written.length = 0;
  recorded.length = 0;
  prompts.length = 0;
  for (const m of [updateMany, resume, sendAIMessage]) m.mockClear();
});

describe('applyQuestionAnswerByKind — screen mock question', () => {
  it('choosing mock-2 records it and resumes to research_done', async () => {
    const result = await answer('mock-2');
    expect(result.toStatus).toBe('research_done');
    expect(resume).toHaveBeenCalledTimes(1);
    const chosen = recorded.filter((r) => r.cause === 'screen_mock_chosen');
    expect(chosen).toHaveLength(1);
    expect(chosen[0].toStatus).toBe('research_done');
    expect(chosen[0].metadata).toMatchObject({
      round: 1,
      mockId: 'mock-2',
      summary: '案2の狙い',
      html: round1Mocks[1].html,
      questionTransitionId: 77,
    });
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  it('none with a reason raises round 2 and keeps round 1', async () => {
    const result = await answer('none', '配色が暗すぎる');
    expect(result.toStatus).toBe('awaiting_question');
    expect(resume).not.toHaveBeenCalled();
    expect(sendAIMessage).toHaveBeenCalledTimes(3);
    // The earlier round and the reason go to the model, so the new mocks differ from them.
    for (const prompt of prompts) {
      expect(prompt).toContain('配色が暗すぎる');
      expect(prompt).toContain('old1');
      expect(prompt).toContain('old3');
    }
    const last = mockRows().pop();
    expect(last?.metadata).toMatchObject({
      round: 2,
      state: 'ready',
      questionId: 'screen-mock-r2',
      rejections: [{ round: 1, reason: '配色が暗すぎる' }],
    });
    expect((last?.metadata.mocks as { summary: string }[]).map((m) => m.summary)).toEqual([
      '作り直し1',
      '作り直し2',
      '作り直し3',
    ]);
    // Nothing of round 1 is rewritten or removed: the new rows are only appended.
    expect(recorded.some((r) => r.cause === 'screen_mock_chosen')).toBe(false);
    expect(written[written.length - 1]).toContain('screen-mock-r2');
  });

  it('none with an empty reason is rejected', async () => {
    for (const text of ['', '   ', '　　']) {
      await expect(answer('none', text)).rejects.toThrow('理由');
    }
    expect(updateMany).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(0);
    expect(resume).not.toHaveBeenCalled();
  });

  it('a system answer to the mock question is rejected', async () => {
    await expect(answer('mock-1', '採用', { actor: 'system' })).rejects.toThrow('人だけ');
    expect(updateMany).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(0);
  });

  it('a second answer to round 1 after round 2 is rejected', async () => {
    pause = mockPause({ round: 2, questionId: 'screen-mock-r2' });
    await expect(answer('mock-1')).rejects.toThrow('新しい回');
    expect(recorded).toHaveLength(0);
    expect(resume).not.toHaveBeenCalled();
  });

  it('rejects keys that the state does not offer', async () => {
    await expect(answer('mock-9')).rejects.toThrow('選べない');
    await expect(answer('regenerate')).rejects.toThrow('選べない');
    await expect(
      applyQuestionAnswerByKind({ taskId: 1913, actor: 'user', answer: 'x', selections: [] }),
    ).rejects.toThrow('1つ');
    expect(recorded).toHaveLength(0);
  });

  it('regenerate on a failed round raises the next round', async () => {
    pause = mockPause({ state: 'failed', mocks: [], failureReason: 'timeout' });
    const result = await answer('regenerate', '作り直し');
    expect(result.toStatus).toBe('awaiting_question');
    expect(sendAIMessage).toHaveBeenCalledTimes(3);
    expect(mockRows().pop()?.metadata).toMatchObject({ round: 2, state: 'ready' });
    // A failed round offers regenerate only; a mock key is refused.
    recorded.length = 0;
    pause = mockPause({ state: 'failed', mocks: [], failureReason: 'timeout' });
    await expect(answer('mock-1')).rejects.toThrow('選べない');
  });
});

describe('applyQuestionAnswerByKind — a chosen mock that cannot be saved', () => {
  it('fails the answer and does not resume', async () => {
    failChosenWrite = true;
    await expect(answer('mock-2')).rejects.toThrow('write failed');
    expect(resume).not.toHaveBeenCalled();
    expect(recorded.filter((r) => r.cause === 'screen_mock_chosen')).toHaveLength(0);
  });
});

describe('applyQuestionAnswerByKind — mocks after an earlier question', () => {
  it('criteria answer with changesScreen raises the mock question', async () => {
    pause = {
      id: 12,
      cause: 'criteria_review_question',
      fromStatus: 'research_done',
      metadata: JSON.stringify({ previousStatus: 'research_done', kind: 'execution_continuation' }),
    };
    research =
      '調査\n```json task-fit\n{"plannedFiles":["rapitas-frontend/src/a.tsx"],"changesScreen":true}\n```';
    const result = await applyQuestionAnswerByKind({
      taskId: 1913,
      actor: 'user',
      answer: '推奨で',
      selections: [{ questionId: 'criteria-review', selectedKey: 'A' }],
    });
    expect(result.toStatus).toBe('awaiting_question');
    expect(resume).not.toHaveBeenCalled();
    expect(mockRows().pop()?.metadata).toMatchObject({ round: 1, state: 'ready' });
  });

  it('a delegated criteria answer that raises mocks keeps the mark', async () => {
    pause = {
      id: 12,
      cause: 'criteria_review_question',
      fromStatus: 'research_done',
      metadata: JSON.stringify({ previousStatus: 'research_done', kind: 'execution_continuation' }),
    };
    research =
      '調査\n```json task-fit\n{"plannedFiles":["rapitas-frontend/src/a.tsx"],"changesScreen":true}\n```';
    await applyQuestionAnswerByKind({
      taskId: 1913,
      actor: 'system',
      answer: '推奨で',
      selections: [{ questionId: 'criteria-review', selectedKey: 'A' }],
      extraMetadata: { rapiDelegation: { v: 1 } },
    });
    const at = recorded.findIndex((r) => r.cause === 'question_resolved');
    expect(recorded.filter((r) => r.cause === 'question_resolved')).toHaveLength(1);
    expect(recorded[at].metadata).toMatchObject({ rapiDelegation: { v: 1 } });
    expect(at).toBeGreaterThan(recorded.map((r) => r.cause).lastIndexOf('screen_mock_question'));
  });

  it('criteria answer without changesScreen resumes as before', async () => {
    pause = {
      id: 12,
      cause: 'criteria_review_question',
      fromStatus: 'research_done',
      metadata: JSON.stringify({ previousStatus: 'research_done', kind: 'execution_continuation' }),
    };
    research = '調査\n```json task-fit\n{"plannedFiles":["a.ts"]}\n```';
    await applyQuestionAnswerByKind({ taskId: 1913, actor: 'user', answer: '推奨で' });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });
});

describe('comments on a mock (#1965)', () => {
  const whole = { text: '全体に余白を', target: null };
  const single = (over: Row = {}) => ({
    previousStatus: 'research_done',
    kind: 'execution_continuation',
    round: 2,
    state: 'ready',
    questionId: 'screen-mock-r2',
    mocks: [{ id: 'mock-1', summary: '1枚', html: round1Mocks[0].html }],
    rejections: [],
    variant: 'single',
    baseRound: 1,
    sourceKey: 'mock-1',
    comments: [whole],
    ...over,
  });

  it('A3 A4 A5 A7 through applyScreenMockAnswer', async () => {
    const { applyScreenMockAnswer } = await import('./screen-mock-answer');
    const input = (key: string, comments: unknown[]) => ({
      taskId: 1913,
      actor: 'user' as const,
      answer: '回答',
      selections: [{ questionId: 'screen-mock-r2', selectedKey: key }],
      meta: single(),
      comments,
      pauseId: 77,
    });
    expect(await applyScreenMockAnswer(input('proceed', []))).toBe('resume');
    expect(recorded.filter((r) => r.cause === 'screen_mock_chosen')).toHaveLength(1);
    expect(sendAIMessage).not.toHaveBeenCalled();
    pause = {
      id: 77,
      cause: 'screen_mock_question',
      fromStatus: 'research_done',
      metadata: JSON.stringify(single()),
    };
    expect(await applyScreenMockAnswer(input('send-comments', [whole]))).toBe('asked');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    // A7: a failed single re-draw is retried from the input it kept, still as a single mock.
    const failed = single({
      state: 'failed',
      mocks: [],
      retry: { baseHtml: '<p>x</p>', comments: [whole] },
    });
    recorded.length = 0;
    pause = {
      id: 78,
      cause: 'screen_mock_question',
      fromStatus: 'awaiting_question',
      metadata: JSON.stringify(failed),
    };
    const retry = { ...input('regenerate', []), meta: failed };
    expect(await applyScreenMockAnswer(retry)).toBe('asked');
    expect(sendAIMessage).toHaveBeenCalledTimes(2);
  });

  it('comments reach mockAnswer through the request reader', async () => {
    const { readAnswerRequest } =
      await import('../../../routes/workflow/handlers/workflow-handlers-resume-answer-request');
    const request = await readAnswerRequest(1913, {
      body: { answer: 'x', comments: [whole] },
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(request.comments).toEqual([whole]);
    await applyQuestionAnswerByKind({
      taskId: 1913,
      actor: 'user',
      answer: request.answer,
      selections: [{ questionId: 'screen-mock-r1', selectedKey: 'mock-1' }],
      comments: request.comments,
    });
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(mockRows().pop()?.metadata).toMatchObject({ variant: 'single', round: 2 });
  });
});
