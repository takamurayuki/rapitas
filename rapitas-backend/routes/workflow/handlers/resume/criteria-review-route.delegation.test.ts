/**
 * criteria-review-route.delegation.test
 *
 * The mark of a delegated criteria answer must survive every path the answer can
 * take (task 2257), including the one that raises the screen-mock question. Runs
 * the real screen-mock-settle and judges the rows with the real demotion check.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = {
  id: number;
  taskId: number;
  createdAt: Date;
  fromStatus: string | null;
  toStatus: string;
  actor: string;
  cause: string;
  phase: string | null;
  metadata: string;
};
const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const rows: Row[] = [];
let nextId = 100;
const addRow = (data: Record<string, unknown>) => {
  const metadata = data.metadata;
  rows.push({
    ...(data as unknown as Row),
    metadata: typeof metadata === 'string' ? metadata : JSON.stringify(metadata ?? {}),
    id: ++nextId,
    createdAt: new Date(),
  });
};
mock.module('../../../../config', () => ({
  prisma: {
    workflowTransition: {
      findFirst: async (a: { where: { cause?: string } }) => {
        const found = [...rows]
          .reverse()
          .find((r) =>
            a.where.cause ? r.cause === a.where.cause : r.toStatus === 'awaiting_question',
          );
        return found ?? null;
      },
      create: async (a: { data: Record<string, unknown> }) => {
        addRow(a.data);
        return {};
      },
    },
    task: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({
        id: 2257,
        title: '画面を変える',
        description: '説明',
        acceptanceCriteria: ['条件1'],
        workflowStatus: 'awaiting_question',
      }),
    },
  },
  createLogger: () => noopLogger,
}));
mock.module('../../../../config/logger', () => ({ createLogger: () => noopLogger }));
let research = '';
mock.module('../../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async () => research,
  writeWorkflowFile: async () => undefined,
}));
mock.module('../../../../services/workflow/research-criteria-review', () => ({
  applyCriteriaReviewSelection: async () => true,
}));
let switched = false;
const fileFit = mock(async (_i: { resolvedMetadata: Record<string, unknown> }) => switched);
mock.module('../../../../services/workflow/task-fit/file-split/research-file-fit-answer', () => ({
  applyPendingResearchFileFit: fileFit,
}));
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async (input: Record<string, unknown>) => addRow(input),
}));
mock.module('../../../../services/communication/notification-service', () => ({
  notifyIntakeQuestionPending: async () => undefined,
}));
let failGeneration = false;
const sendAIMessage = mock(async () => {
  if (failGeneration) throw new Error('model down');
  return {
    content:
      '```json screen-mock\n' +
      JSON.stringify({ summary: '案', html: '<!doctype html><html><body>a</body></html>' }) +
      '\n```',
  };
});
mock.module('../../../../utils/ai-client', () => ({ sendAIMessage }));

const { applyCriteriaReviewAnswer } = await import('./criteria-review-route');
const { assessDelegatedAnswers } =
  await import('../../../../services/supervision/delegation/delegation-demotion');
const { buildDelegationMarker, DELEGATION_MARKER_KEY } =
  await import('../../../../services/workflow/delegated-answer-marker');

const SCREEN =
  '調査\n```json task-fit\n{"plannedFiles":["rapitas-frontend/src/a.tsx"],"changesScreen":true}\n```';
const NO_SCREEN = '調査\n```json task-fit\n{"plannedFiles":["a.ts"]}\n```';
const PAUSE_ID = 12;
const delegated = {
  [DELEGATION_MARKER_KEY]: buildDelegationMarker({
    category: 'design_choice',
    activationId: 'act-1',
    pauseTransitionId: PAUSE_ID,
    shadowActionId: 4393,
  }),
};
const run = (extraMetadata: Record<string, unknown> | undefined) =>
  applyCriteriaReviewAnswer({
    taskId: 2257,
    meta: { previousStatus: 'research_done' },
    kind: 'execution_continuation',
    answer: '推奨で',
    selections: [{ questionId: 'design:d1', selectedKey: 'A' }],
    extraMetadata,
    stopOverridden: false,
  });
const resolved = () => rows.filter((r) => r.cause === 'question_resolved');
const mockRows = () => rows.filter((r) => r.cause === 'screen_mock_question');

/** Judge the written rows the way readDelegatedAnswers reads them. */
function assess() {
  const now = new Date();
  return assessDelegatedAnswers({
    category: 'design_choice',
    state: {
      version: 1,
      category: 'design_choice',
      state: 'active',
      activationId: 'act-1',
      activationTransitionId: 1,
      baseline: { bad: 0, total: 20, keys: [] },
      reason: null,
      at: new Date(0).toISOString(),
    },
    marked: resolved().filter((r) => r.metadata.includes(`"${DELEGATION_MARKER_KEY}":`)),
    audits: [
      {
        id: 4393,
        createdAt: now,
        // Older than the settle window, or a missing mark would go unnoticed.
        resultJson: JSON.stringify({
          category: 'design_choice',
          activationId: 'act-1',
          pauseTransitionId: PAUSE_ID,
          appliedAt: new Date(now.getTime() - 3_600_000).toISOString(),
        }),
      },
    ],
    tasks: new Map([[2257, { transitions: rows, status: 'awaiting_question' }]]),
    now,
  });
}

beforeEach(() => {
  rows.length = 0;
  research = SCREEN;
  switched = false;
  failGeneration = false;
  fileFit.mockClear();
  sendAIMessage.mockClear();
});

describe('applyCriteriaReviewAnswer — the delegation mark', () => {
  it('delegated answer that raises mocks leaves a marked resolved row after the mock rows', async () => {
    expect(await run(delegated)).toBe(true);
    expect(assess()).toEqual([{ key: `pause:${PAUSE_ID}`, outcome: 'unsettled' }]);
    expect(resolved()).toHaveLength(1);
    expect(mockRows()).toHaveLength(2);
    const [row] = resolved();
    expect(row.id).toBeGreaterThan(mockRows()[1].id);
    expect(row).toMatchObject({
      taskId: 2257,
      fromStatus: 'awaiting_question',
      toStatus: 'research_done',
      actor: 'system',
      phase: 'research',
    });
    expect(JSON.parse(row.metadata)).toMatchObject({
      ...delegated,
      kind: 'execution_continuation',
      answer: '推奨で',
      selections: [{ questionId: 'design:d1', selectedKey: 'A' }],
      followedBy: 'screen_mock_question',
    });
  });

  it('delegated answer without a screen change writes no row here', async () => {
    research = NO_SCREEN;
    expect(await run(delegated)).toBe(false);
    expect(rows).toHaveLength(0);
  });

  it('delegated answer that switches to the split question keeps the mark and adds no row', async () => {
    switched = true;
    expect(await run(delegated)).toBe(true);
    expect(fileFit.mock.calls[0][0].resolvedMetadata).toMatchObject(delegated);
    expect(rows).toHaveLength(0);
    expect(sendAIMessage).not.toHaveBeenCalled();
  });

  it("a person's answer that raises mocks writes no resolved row", async () => {
    expect(await run(undefined)).toBe(true);
    expect(mockRows()).toHaveLength(2);
    expect(resolved()).toHaveLength(0);
  });

  it('extra metadata without the mark writes no resolved row', async () => {
    expect(await run({ source: 'timeout' })).toBe(true);
    expect(resolved()).toHaveLength(0);
  });

  it('a failed mock generation still leaves the marked row', async () => {
    failGeneration = true;
    expect(await run(delegated)).toBe(true);
    expect(JSON.parse(mockRows()[1].metadata).state).toBe('failed');
    expect(resolved()).toHaveLength(1);
    expect(resolved()[0].id).toBeGreaterThan(mockRows()[1].id);
  });
});
