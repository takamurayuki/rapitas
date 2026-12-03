/**
 * reply-to-record tests (task 1604, acceptance 4 / verify R5)
 *
 * "1588 の質問に A で答えて" from ラピ's chat, all the way to the record: the
 * reply proposal preselects A, the body the confirmation card sends (the
 * frontend's composeStructuredAnswer shape) passes the human answer handler,
 * and the answer ends up appended to question.md with a question_resolved
 * transition. The answer handler is the person's route — ラピ's code never
 * calls it; this test plays the screen.
 *
 * The database, the file store and the transition recorder are stand-ins.
 * The transition is written by restoreStatusWithAnswer's transaction.
 * The dispatch between handler and resume is replaced by a recorder so the
 * test can hand its arguments to the real resume step, as the dispatch does
 * for an execution_continuation question (workflow-handlers-resume-dispatch.ts).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

let written: Array<{ taskId: number; fileType: string; content: string }> = [];
let transitions: Array<Record<string, unknown>> = [];
let dispatched: Array<Record<string, unknown>> = [];

const QUESTION = [
  '# 質問',
  '```json:options',
  JSON.stringify({
    kind: 'execution_continuation',
    questions: [
      {
        id: 'Q1',
        summary: '方式',
        options: [
          { key: 'A', label: '方式A', consequence: '計画どおり' },
          { key: 'B', label: '方式B' },
        ],
        recommended: 'A',
        recommendedReason: '計画の§設計判断の根拠',
      },
    ],
  }),
  '```',
].join('\n');

const taskStub = {
  findUnique: async () => ({
    id: 1588,
    status: 'in-progress',
    workflowStatus: 'awaiting_question',
    workflowMode: null,
    parentId: null,
  }),
  update: async () => ({}),
  updateMany: async () => ({ count: 1 }),
};

const findTransition = async () => ({
  metadata: { previousStatus: 'in_progress' },
  fromStatus: 'in_progress',
});

// NOTE: question_resolved is written by restoreStatusWithAnswer's transaction
// (tx.workflowTransition.create), not recordTransition, so the stub records it here.
const txStub = {
  workflowTransition: {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      transitions.push({
        ...data,
        metadata: typeof data.metadata === 'string' ? JSON.parse(data.metadata) : data.metadata,
      });
      return {};
    },
    findFirst: findTransition,
  },
  task: taskStub,
};

const prismaStub = {
  $transaction: async <T>(fn: (tx: typeof txStub) => Promise<T>): Promise<T> => fn(txStub),
  task: taskStub,
  workflowTransition: {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      transitions.push(data);
      return data;
    },
    findFirst: findTransition,
  },
};
mock.module('../../../config', () => ({ prisma: prismaStub, createLogger: () => noopLogger }));
mock.module('../../../config/database', () => ({
  prisma: prismaStub,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../workflow/transition-recorder', () => ({
  recordTransition: async (input: Record<string, unknown>) => {
    transitions.push(input);
  },
}));
mock.module('../../workflow/workflow-file-utils', () => ({
  readWorkflowFile: async () => QUESTION,
  writeWorkflowFile: async (taskId: number, fileType: string, content: string) => {
    written.push({ taskId, fileType, content });
    return '';
  },
  archiveWorkflowFile: async () => {},
}));
mock.module('../../workflow/task-lifecycle-lock', () => ({
  withTaskLifecycleLock: (_id: number, fn: () => unknown) => fn(),
}));
mock.module('../../workflow/halt-release', () => ({
  releaseHaltOnHumanAnswer: async () => false,
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-redispatch', () => ({
  triggerReExecutionAfterAnswer: async () => {},
  triggerRedispatchAfterResume: async () => {},
}));
mock.module('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch', () => ({
  applyQuestionAnswerByKind: async (args: Record<string, unknown>) => {
    dispatched.push(args);
    return { taskId: 1588, ok: true, toStatus: 'in_progress', kind: 'execution_continuation' };
  },
}));

const { proposeReply } = await import('./reply-proposal');
const { source, task } = await import('./status-source.fixture');
const { handleAnswerWorkflowQuestion } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume');
const { applyResumeFromQuestionAnswerLocked } =
  await import('../../../routes/workflow/handlers/workflow-handlers-resume-continuation');

/**
 * The body ReplyConfirmCard sends, built the way the frontend's
 * composeStructuredAnswer builds it (`## <id>: <summary>` + `選択: …`).
 */
function cardBody(draft: Awaited<ReturnType<typeof proposeReply>>) {
  if (draft.status !== 'ready') throw new Error(draft.status);
  const parts: string[] = [];
  const selections = draft.questions.map((q) => {
    const opt = q.options.find((o) => o.key === q.selectedKey);
    const body = opt
      ? opt.consequence
        ? `選択: ${opt.label}（影響: ${opt.consequence}）`
        : `選択: ${opt.label}`
      : '';
    parts.push(`## ${q.id}: ${q.summary}\n${body}`);
    return { questionId: q.id, selectedKey: q.selectedKey };
  });
  return { answer: parts.join('\n\n'), selections };
}

beforeEach(() => {
  written = [];
  transitions = [];
  dispatched = [];
});

describe('a reply from the chat reaches the record', () => {
  test('the proposal, the card body, the human route and the question.md append', async () => {
    const draft = await proposeReply(
      source({
        tasks: [task(1588, { workflowStatus: 'awaiting_question' })],
        questions: { 1588: QUESTION },
      }),
      { text: '1588 の質問に A で答えて' },
    );
    const body = cardBody(draft);
    expect(body.selections).toEqual([{ questionId: 'Q1', selectedKey: 'A' }]);

    await handleAnswerWorkflowQuestion({
      params: { taskId: '1588' },
      body,
      set: {},
      headers: { 'x-rapitas-source': 'ui' },
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      taskId: 1588,
      answer: body.answer,
      selections: [{ questionId: 'Q1', selectedKey: 'A' }],
    });

    // What the dispatch does next for an execution_continuation question.
    await applyResumeFromQuestionAnswerLocked({
      taskId: 1588,
      actor: dispatched[0].actor as 'user',
      answer: dispatched[0].answer as string,
    });
    const q = written.find((w) => w.fileType === 'question');
    expect(q?.taskId).toBe(1588);
    expect(q?.content).toContain('## 回答');
    expect(q?.content).toContain('選択: 方式A（影響: 計画どおり）');
    expect(transitions).toContainEqual(
      expect.objectContaining({
        taskId: 1588,
        cause: 'question_resolved',
        toStatus: 'in_progress',
      }),
    );
  });

  test('a body sent without the human header is refused and records nothing', async () => {
    const draft = await proposeReply(
      source({
        tasks: [task(1588, { workflowStatus: 'awaiting_question' })],
        questions: { 1588: QUESTION },
      }),
      { text: '1588 の質問に A で答えて' },
    );
    const set: { status?: number } = {};
    await expect(
      handleAnswerWorkflowQuestion({
        params: { taskId: '1588' },
        body: cardBody(draft),
        set,
        headers: {},
      }),
    ).rejects.toThrow('X-Rapitas-Source');
    expect(dispatched).toHaveLength(0);
    expect(written).toHaveLength(0);
  });

  test('selections sent as an object instead of an array are refused', async () => {
    const set: { status?: number } = {};
    await expect(
      handleAnswerWorkflowQuestion({
        params: { taskId: '1588' },
        body: { answer: 'x', selections: { Q1: 'A' } },
        set,
        headers: { 'x-rapitas-source': 'ui' },
      }),
    ).rejects.toThrow('selections');
    expect(dispatched).toHaveLength(0);
  });
});
