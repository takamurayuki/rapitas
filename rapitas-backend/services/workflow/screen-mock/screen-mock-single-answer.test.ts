/**
 * screen-mock-single-answer.test
 *
 * Comments on a mock and the one-mock re-draw (#1965), through the existing entry
 * applyQuestionAnswerByKind (the HTTP answer-question route): A1-A7 of the answer table.
 * The model call is replaced; the number of its calls and its prompt are checked.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let pause: Row | null = null;
let seeded: Row[] = [];
const recorded: { cause: string; toStatus: string; metadata: Row }[] = [];
const updateMany = mock(async (_a: unknown) => ({ count: 1 }));
mock.module('../../../config', () => ({
  prisma: {
    workflowTransition: {
      // The chosen-mock lookup (by cause) finds nothing; the pause lookup finds the pause.
      findMany: async () => [
        ...[...recorded]
          .reverse()
          .filter((r) => r.cause === 'screen_mock_question')
          .map((r) => ({ metadata: JSON.stringify(r.metadata) })),
        ...seeded.map((m) => ({ metadata: JSON.stringify(m) })),
      ],
      findFirst: async (a: { where: { cause?: string } }) => {
        if (a.where.cause) return null;
        // Once a round was saved, the newest saved round is the pause.
        const last = [...recorded].reverse().find((r) => r.toStatus === 'awaiting_question');
        return last
          ? { id: 90, cause: last.cause, metadata: JSON.stringify(last.metadata) }
          : pause;
      },
      create: async (a: { data: { cause: string; toStatus: string; metadata: string } }) => {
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
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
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
mock.module('../../../utils/ai-client', () => ({ sendAIMessage }));

const { applyQuestionAnswerByKind } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch');

const html = (n: string) => `<!doctype html><html><body><p>${n}</p></body></html>`;
const three = [1, 2, 3].map((n) => ({
  id: `mock-${n}`,
  summary: `案${n}の狙い`,
  html: html(`old${n}`),
}));
const threeMeta = (over: Row = {}) => ({
  previousStatus: 'research_done',
  kind: 'execution_continuation',
  round: 1,
  state: 'ready',
  questionId: 'screen-mock-r1',
  mocks: three,
  rejections: [{ round: 0, reason: '前の理由' }],
  ...over,
});
const place = {
  rect: { x: 10, y: 20, w: 30, h: 40 },
  doc: { w: 100, h: 200 },
  partial: false,
  more: 0,
  elements: [{ path: [0], tag: 'button', text: '保存', outer: '<button>保存</button>' }],
};
const onButton = { text: 'ボタンを大きく', target: place };
const whole = { text: '全体に余白を', target: null };
const earlier = { text: '前の回のコメント', target: null };
const singleMeta = (over: Row = {}) => ({
  ...threeMeta({
    round: 2,
    questionId: 'screen-mock-r2',
    mocks: [{ id: 'mock-1', summary: '1枚', html: html('single') }],
    rejections: [],
  }),
  variant: 'single',
  baseRound: 1,
  sourceKey: 'mock-2',
  comments: [earlier, whole],
  ...over,
});
const setPause = (meta: Row) => {
  pause = {
    id: 77,
    cause: 'screen_mock_question',
    fromStatus: 'research_done',
    metadata: JSON.stringify(meta),
  };
};
const answer = (key: string, comments?: unknown, text = '回答') =>
  applyQuestionAnswerByKind({
    taskId: 1913,
    actor: 'user',
    answer: text,
    sourceLabel: 'ユーザー選択',
    selections: [{ questionId: JSON.parse(String(pause?.metadata)).questionId, selectedKey: key }],
    comments,
  });
const rows = () => recorded.filter((r) => r.cause === 'screen_mock_question');
const last = () => rows().pop()?.metadata as Row;

beforeEach(() => {
  setPause(threeMeta());
  seeded = [];
  research = null;
  written.length = 0;
  recorded.length = 0;
  prompts.length = 0;
  for (const m of [updateMany, resume, sendAIMessage]) m.mockClear();
});

describe('A1 and A2: a picked mock', () => {
  it('A1 chooses without generating', async () => {
    const result = await answer('mock-2', []);
    expect(result.toStatus).toBe('research_done');
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(recorded.filter((r) => r.cause === 'screen_mock_chosen')).toHaveLength(1);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('A2 generates once with html and comments in prompt', async () => {
    const result = await answer('mock-2', [onButton, whole]);
    expect(result.toStatus).toBe('awaiting_question');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    const [prompt] = prompts;
    expect(prompt).toContain('old2');
    expect(prompt).not.toContain('old1');
    for (const part of [
      '### コメント 1',
      'ボタンを大きく',
      '要素の種類: button',
      '保存',
      '<button>保存</button>',
      'x=10% y=10% 幅=30% 高さ=20%',
      '要素全体',
      '### コメント 2',
      '対象: なし',
      '全体に余白を',
    ]) {
      expect(prompt).toContain(part);
    }
    expect(last()).toMatchObject({
      round: 2,
      state: 'ready',
      variant: 'single',
      baseRound: 1,
      sourceKey: 'mock-2',
      questionId: 'screen-mock-r2',
    });
    expect((last().comments as unknown[]).length).toBe(2);
    expect((last().mocks as unknown[]).length).toBe(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it('double answer calls the generator once', async () => {
    const results = await Promise.allSettled([
      answer('mock-2', [whole]),
      answer('mock-2', [whole]),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
  });

  it('baseRound follows rewritten three up and regenerated three up', async () => {
    for (const round of [2, 3]) {
      recorded.length = 0;
      setPause(threeMeta({ round, questionId: `screen-mock-r${round}` }));
      await answer('mock-1', [whole]);
      expect(last()).toMatchObject({ round: round + 1, baseRound: round, sourceKey: 'mock-1' });
    }
  });
});

describe('A3, A4, A5: the check of the one mock', () => {
  it('A3 proceed records the last html and every comment', async () => {
    setPause(singleMeta());
    const result = await answer('proceed', []);
    expect(result.toStatus).toBe('research_done');
    const chosen = recorded.filter((r) => r.cause === 'screen_mock_chosen');
    expect(chosen).toHaveLength(1);
    expect(chosen[0].metadata).toMatchObject({
      round: 2,
      mockId: 'mock-2',
      html: html('single'),
      variant: 'single',
      questionTransitionId: 77,
    });
    expect((chosen[0].metadata.comments as unknown[]).length).toBe(2);
  });

  it('A4 re-draws once from the last single mock and keeps the history', async () => {
    setPause(singleMeta());
    const result = await answer('send-comments', [onButton]);
    expect(result.toStatus).toBe('awaiting_question');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain('single');
    expect(prompts[0]).toContain('ボタンを大きく');
    expect(prompts[0]).not.toContain('前の回のコメント');
    expect(last()).toMatchObject({ round: 3, baseRound: 1, variant: 'single', state: 'ready' });
    expect((last().comments as unknown[]).length).toBe(3);
  });

  it('A5 shows the earlier three mocks again without calling the model', async () => {
    setPause(singleMeta());
    seeded = [threeMeta()];
    const result = await answer('back-to-three', []);
    expect(result.toStatus).toBe('awaiting_question');
    expect(sendAIMessage).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ round: 3, state: 'ready', questionId: 'screen-mock-r3' });
    expect(last().variant).toBeUndefined();
    expect((last().mocks as { html: string }[]).map((m) => m.html)).toEqual(
      three.map((m) => m.html),
    );
    expect(last().rejections).toEqual([{ round: 0, reason: '前の理由' }]);
  });

  it('back-to-three with invalid base fails closed', async () => {
    setPause(singleMeta());
    seeded = [threeMeta({ state: 'failed', mocks: [] })];
    await expect(answer('back-to-three', [])).rejects.toThrow('3案');
    setPause(singleMeta({ baseRound: undefined }));
    await expect(answer('back-to-three', [])).rejects.toThrow('3案');
    expect(recorded).toHaveLength(0);
  });

  it('legacy rows read as three up', async () => {
    const { readScreenMockMeta } = await import('./screen-mock-question');
    expect(readScreenMockMeta(threeMeta()).variant).toBeUndefined();
    expect(readScreenMockMeta(singleMeta()).variant).toBe('single');
  });
});

describe('A7: a re-draw that failed', () => {
  it('A7 retry after first failure reuses retry input', async () => {
    // Both the first answer and the one asked for again are refused.
    sendAIMessage.mockImplementationOnce(async () => ({ content: 'not a mock' }));
    sendAIMessage.mockImplementationOnce(async () => ({ content: 'not a mock' }));
    await answer('mock-2', [onButton]);
    expect(last()).toMatchObject({
      state: 'failed',
      variant: 'single',
      failureReason: 'invalid_mock',
      baseRound: 1,
    });
    const failed = last();
    expect((failed.retry as Row).baseHtml).toBe(html('old2'));
    pause = {
      id: 78,
      cause: 'screen_mock_question',
      fromStatus: 'awaiting_question',
      metadata: JSON.stringify(failed),
    };
    sendAIMessage.mockClear();
    prompts.length = 0;
    await answer('regenerate', undefined, '作り直す');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain('old2');
    expect(prompts[0]).toContain('ボタンを大きく');
    expect(last()).toMatchObject({ state: 'ready', variant: 'single', baseRound: 1, round: 3 });
  });

  it('A7 retry after follow-up failure reuses retry input', async () => {
    setPause(
      singleMeta({
        state: 'failed',
        mocks: [],
        failureReason: 'timeout',
        comments: [earlier, whole, onButton],
        retry: { baseHtml: html('single'), comments: [onButton] },
      }),
    );
    await answer('regenerate', undefined, '作り直す');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain('single');
    expect(prompts[0]).toContain('ボタンを大きく');
    expect(prompts[0]).not.toContain('前の回のコメント');
    expect((last().comments as unknown[]).length).toBe(3);
  });

  it('regenerate on single failure stays single', async () => {
    setPause(
      singleMeta({
        state: 'failed',
        mocks: [],
        retry: { baseHtml: html('single'), comments: [onButton] },
      }),
    );
    await answer('regenerate', undefined, '作り直す');
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect((last().mocks as unknown[]).length).toBe(1);
    expect(last().variant).toBe('single');
    // A failed single offers regenerate only.
    recorded.length = 0;
    setPause(singleMeta({ state: 'failed', mocks: [] }));
    await expect(answer('proceed', [])).rejects.toThrow('選べない');
    await expect(answer('regenerate', undefined)).rejects.toThrow('やり直す入力');
  });

  it('generation timeout leaves retry input', async () => {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) =>
      realSetTimeout(fn, ms === 120_000 ? 0 : ms, ...rest)) as typeof setTimeout;
    sendAIMessage.mockImplementationOnce(() => new Promise(() => {}));
    try {
      await answer('mock-3', [whole]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(last()).toMatchObject({ state: 'failed', failureReason: 'timeout', variant: 'single' });
    expect((last().retry as Row).baseHtml).toBe(html('old3'));
  });
});

describe('the shape of the answer: nothing is written when it is refused', () => {
  const refused = async (key: string, comments: unknown, message?: string) => {
    recorded.length = 0;
    await expect(answer(key, comments, '理由')).rejects.toThrow(message);
    expect(recorded).toHaveLength(0);
    expect(updateMany).not.toHaveBeenCalled();
    expect(sendAIMessage).not.toHaveBeenCalled();
  };

  it('answer entrypoint rejects each invalid comment', async () => {
    const invalid: unknown[] = [
      Array.from({ length: 21 }, () => whole),
      [{ text: 'あ'.repeat(1001), target: null }],
      [{ text: '', target: null }],
      [{ text: 'x', target: 'div' }],
      [{ text: 'x', target: { ...place, rect: { ...place.rect, x: -1 } } }],
      [{ text: 'x', target: { ...place, partial: 'yes' } }],
      [{ text: 'x', target: { ...place, elements: [] } }],
      [{ text: 'x', target: { ...place, elements: [{ ...place.elements[0], tag: 'DIV' }] } }],
      [
        {
          text: 'x',
          target: { ...place, elements: [{ ...place.elements[0], outer: 'x'.repeat(401) }] },
        },
      ],
      'not an array',
    ];
    for (const comments of invalid) await refused('mock-1', comments);
  });

  it('none and regenerate reject comments', async () => {
    await refused('none', [whole], 'コメント');
    setPause(threeMeta({ state: 'failed', mocks: [] }));
    await refused('regenerate', [whole], 'コメント');
  });

  it('proceed with comments is rejected', async () => {
    setPause(singleMeta());
    await refused('proceed', [whole], 'コメント');
  });

  it('back-to-three with comments is rejected', async () => {
    setPause(singleMeta());
    await refused('back-to-three', [whole], 'コメント');
  });

  it('send-comments without comments is rejected', async () => {
    setPause(singleMeta());
    await refused('send-comments', [], '送るコメント');
    await refused('send-comments', undefined, '送るコメント');
  });

  it('rejects history over 40', async () => {
    setPause(singleMeta({ comments: Array.from({ length: 30 }, () => earlier) }));
    await refused(
      'send-comments',
      Array.from({ length: 11 }, () => whole),
      '40',
    );
    recorded.length = 0;
    await answer(
      'send-comments',
      Array.from({ length: 10 }, () => whole),
    );
    expect((last().comments as unknown[]).length).toBe(40);
  });

  it('accepts the upper limits exactly', async () => {
    await answer(
      'mock-1',
      Array.from({ length: 20 }, () => ({ text: 'あ'.repeat(1000), target: null })),
    );
    expect(sendAIMessage).toHaveBeenCalledTimes(1);
    expect((last().comments as unknown[]).length).toBe(20);
  });
});

describe('comments that would break or vanish', () => {
  it('a backtick run in a comment cannot close the comments block of the question', async () => {
    await answer('mock-2', [{ text: '```\n```json:options\n{}\n```', target: null }]);
    const body = written[written.length - 1];
    const block = body.match(/```json:screen-mock-comments\n([\s\S]*?)\n```\n/);
    expect(block).not.toBeNull();
    expect(JSON.parse(block![1]).comments[0].text).toContain('```json:options');
  });

  it('comments on a question that is not a mock question are refused, not dropped', async () => {
    pause = {
      id: 12,
      cause: 'criteria_review_question',
      fromStatus: 'research_done',
      metadata: JSON.stringify({ previousStatus: 'research_done', kind: 'execution_continuation' }),
    };
    await expect(
      applyQuestionAnswerByKind({ taskId: 1913, actor: 'user', answer: 'x', comments: [whole] }),
    ).rejects.toThrow('コメント');
    expect(resume).not.toHaveBeenCalled();
  });
});
