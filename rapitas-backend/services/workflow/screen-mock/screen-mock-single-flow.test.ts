/**
 * screen-mock-single-flow.test
 *
 * The refusals and the interruptions of the one-mock flow (#1965), through the existing entry
 * applyQuestionAnswerByKind: malformed comments, a base of the wrong size, a stale result,
 * a repeated proceed, a failed read and the picks that follow A5 and A6.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Row = Record<string, unknown>;
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let pause: Row | null = null;
let seeded: Row[] = [];
let failRead = false;
let workingDirectory: string | null = null;
let failRulesRead = false;
const recorded: { cause: string; toStatus: string; metadata: Row }[] = [];
const updateMany = mock(async (_a: unknown) => ({ count: 1 }));
mock.module('../../../config', () => ({
  prisma: {
    workflowTransition: {
      // The chosen-mock lookup (by cause) finds nothing; the pause lookup finds the pause.
      findMany: async () => {
        if (failRead) throw new Error('read failed');
        return [
          ...[...recorded]
            .reverse()
            .filter((r) => r.cause === 'screen_mock_question')
            .map((r) => ({ metadata: JSON.stringify(r.metadata) })),
          ...seeded.map((m) => ({ metadata: JSON.stringify(m) })),
        ];
      },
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
      findUnique: async (a: { select?: { workingDirectory?: boolean } }) => {
        // Only the design-rules read selects the working directory.
        if (failRulesRead && a.select?.workingDirectory) throw new Error('db down');
        return {
          id: 1913,
          title: '画面を変える',
          description: '説明',
          acceptanceCriteria: ['条件1'],
          workflowStatus: 'awaiting_question',
          updatedAt: new Date(),
          workingDirectory,
        };
      },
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

beforeEach(() => {
  setPause(threeMeta());
  seeded = [];
  research = null;
  written.length = 0;
  recorded.length = 0;
  prompts.length = 0;
  for (const m of [updateMany, resume, sendAIMessage]) m.mockClear();
});

const answerQ = (questionId: string, key: string, comments?: unknown, text = '回答') =>
  applyQuestionAnswerByKind({
    taskId: 1913,
    actor: 'user',
    answer: text,
    selections: [{ questionId, selectedKey: key }],
    comments,
  });
const rowsOf = () => recorded.filter((r) => r.cause === 'screen_mock_question');
const lastRow = () => rowsOf().pop()?.metadata as Row;
const validAi = {
  content:
    '```json screen-mock\n' + JSON.stringify({ summary: 's', html: html('fresh') }) + '\n```',
};

beforeEach(() => {
  setPause(threeMeta());
  seeded = [];
  failRead = false;
  workingDirectory = null;
  failRulesRead = false;
  research = null;
  written.length = 0;
  recorded.length = 0;
  prompts.length = 0;
  for (const m of [updateMany, resume, sendAIMessage]) m.mockClear();
});

const refusedWith = async (comments: unknown) => {
  recorded.length = 0;
  await expect(answerQ('screen-mock-r1', 'mock-1', comments)).rejects.toThrow();
  expect(recorded).toHaveLength(0);
  expect(updateMany).not.toHaveBeenCalled();
  expect(sendAIMessage).not.toHaveBeenCalled();
};
const withTarget = (over: Row) => [{ text: 'x', target: { ...place, ...over } }];

describe('every condition of a comment is refused at the answer entry', () => {
  it('null comments and a comment without a target are refused', async () => {
    await refusedWith(null);
    await refusedWith([{ text: 'x' }]);
  });

  it('doc, more, path, element text and rect each have their refusal', async () => {
    await refusedWith(withTarget({ doc: { w: -1, h: 5 } }));
    await refusedWith(withTarget({ doc: { w: 5, h: Number.NaN } }));
    await refusedWith(withTarget({ rect: { ...place.rect, h: '5' } }));
    await refusedWith(withTarget({ more: -1 }));
    await refusedWith(withTarget({ more: 1.5 }));
    await refusedWith(
      withTarget({ elements: Array.from({ length: 11 }, () => place.elements[0]) }),
    );
    const el = place.elements[0];
    await refusedWith(withTarget({ elements: [{ ...el, path: Array(41).fill(0) }] }));
    await refusedWith(withTarget({ elements: [{ ...el, path: [-1] }] }));
    await refusedWith(withTarget({ elements: [{ ...el, text: 'x'.repeat(121) }] }));
    await refusedWith(withTarget({ elements: [{ ...el, tag: 'a'.repeat(13) }] }));
  });
});

describe('A5 returns only to a complete three-mock row', () => {
  it('a base with 1, 2 or 4 mocks is refused and nothing is written', async () => {
    for (const mocks of [three.slice(0, 1), three.slice(0, 2), [...three, three[0]]]) {
      recorded.length = 0;
      setPause(singleMeta());
      seeded = [threeMeta({ mocks })];
      await expect(answerQ('screen-mock-r2', 'back-to-three', [])).rejects.toThrow('3案');
      expect(recorded).toHaveLength(0);
    }
  });

  it('a failed read of the base writes nothing', async () => {
    setPause(singleMeta());
    failRead = true;
    await expect(answerQ('screen-mock-r2', 'back-to-three', [])).rejects.toThrow('read failed');
    expect(recorded).toHaveLength(0);
  });
});

describe('interruptions of the one-mock flow', () => {
  it('a result that arrives after a newer round is dropped, not saved', async () => {
    sendAIMessage.mockImplementationOnce(async () => {
      recorded.push({
        cause: 'screen_mock_question',
        toStatus: 'awaiting_question',
        metadata: threeMeta({ round: 5, questionId: 'screen-mock-r5' }),
      });
      return validAi;
    });
    await answerQ('screen-mock-r1', 'mock-2', [whole]);
    expect(
      recorded.filter(
        (r) =>
          (r.metadata as Row).variant === 'single' && (r.metadata as Row).state !== 'generating',
      ),
    ).toHaveLength(0);
    expect((lastRow() as Row).round).toBe(5);
  });

  it('a second proceed leaves the same chosen record', async () => {
    setPause(singleMeta());
    await answerQ('screen-mock-r2', 'proceed', []);
    await answerQ('screen-mock-r2', 'proceed', []);
    const chosen = recorded.filter((r) => r.cause === 'screen_mock_chosen');
    expect(chosen).toHaveLength(2);
    expect(chosen[1].metadata).toEqual(chosen[0].metadata);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('A5 then a commented pick: baseRound follows the rewritten three-up', async () => {
    setPause(singleMeta());
    seeded = [threeMeta()];
    await answerQ('screen-mock-r2', 'back-to-three', []);
    expect(lastRow()).toMatchObject({ round: 3, questionId: 'screen-mock-r3', state: 'ready' });
    await answerQ('screen-mock-r3', 'mock-2', [whole]);
    expect(lastRow()).toMatchObject({
      round: 4,
      variant: 'single',
      baseRound: 3,
      sourceKey: 'mock-2',
    });
  });

  it('A6 then a commented pick: baseRound follows the regenerated three-up', async () => {
    await answerQ('screen-mock-r1', 'none', undefined, '配色が暗い');
    expect(sendAIMessage).toHaveBeenCalledTimes(3);
    expect(lastRow()).toMatchObject({ round: 2, state: 'ready' });
    await answerQ('screen-mock-r2', 'mock-3', [whole]);
    expect(sendAIMessage).toHaveBeenCalledTimes(4);
    expect(lastRow()).toMatchObject({
      round: 3,
      variant: 'single',
      baseRound: 2,
      sourceKey: 'mock-3',
    });
  });
});

// The single re-draw picks the design rules the same way as the three mocks (#2060).
describe('design rules of the single re-draw', () => {
  const RAPITAS_RULE = 'AI-generated look';
  const projects: string[] = [];
  const project = (visual?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'mock-project-'));
    projects.push(dir);
    if (visual) {
      mkdirSync(join(dir, 'docs', 'design'), { recursive: true });
      writeFileSync(join(dir, 'docs', 'design', 'visual.md'), visual);
    }
    return dir;
  };
  afterEach(() => {
    for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const sentPrompt = async () => {
    await answerQ('screen-mock-r1', 'mock-2', [whole]);
    expect(prompts).toHaveLength(1);
    return prompts[0];
  };

  it('passes the rapitas rules to the single re-draw of a rapitas task', async () => {
    workingDirectory = join(import.meta.dir, '../../../..');
    expect(await sentPrompt()).toContain(RAPITAS_RULE);
  });

  it('passes the project visual.md to the single re-draw', async () => {
    workingDirectory = project('PROJECT-VISUAL-RULE');
    const prompt = await sentPrompt();
    expect(prompt).toContain('PROJECT-VISUAL-RULE');
    expect(prompt).not.toContain(RAPITAS_RULE);
  });

  it('asks to follow the existing screen style without visual.md', async () => {
    workingDirectory = project();
    const prompt = await sentPrompt();
    expect(prompt).toContain('このプロジェクトの既存の画面のスタイル（CSS）に合わせる');
    expect(prompt).not.toContain('## デザインの決まり');
    expect(prompt).not.toContain(RAPITAS_RULE);
  });

  it('decides the same for the three mocks and the single re-draw of one project', async () => {
    workingDirectory = project('PROJECT-VISUAL-RULE');
    await answerQ('screen-mock-r1', 'none', undefined, '配色が暗い');
    await answerQ('screen-mock-r2', 'mock-3', [whole]);
    expect(prompts).toHaveLength(4);
    for (const prompt of prompts) {
      expect(prompt).toContain('PROJECT-VISUAL-RULE');
      expect(prompt).not.toContain(RAPITAS_RULE);
    }
  });

  it('does not fall back to the rapitas rules when the re-draw cannot read the task', async () => {
    failRulesRead = true;
    await answerQ('screen-mock-r1', 'mock-2', [whole]);
    expect(lastRow()).toMatchObject({ state: 'failed', failureReason: 'generation_failed' });
    expect(sendAIMessage).not.toHaveBeenCalled();
  });
});
