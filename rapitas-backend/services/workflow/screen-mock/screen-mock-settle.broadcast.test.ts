/**
 * screen-mock-settle.broadcast.test
 *
 * When the mocks are ready (or failed), the open task page must be told: the
 * question sits at awaiting_question, which no viewer polls, so without a
 * task update the page kept showing "モックを作っています" with only
 * 作り直す — the three mocks saved a minute later never appeared (task 2329,
 * 2026-12-26). The entry is settleCriteriaFromResearch, as in production.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
let row: Row = {};
let claimCount = 1;
let latestPauseCause: string | null = null;
let chosenRow: Row | null = null;
let failCreate = false;
let holdReady: { reached: () => void; wait: Promise<void> } | null = null;
let findUniqueError: Error | null = null;
let splitRow: Row | null = null;
let researchFile: string | null = null;
const transitions: { cause: string; toStatus: string; metadata: Row }[] = [];
const updateMany = mock(async (_a: { data: Row }) => ({ count: claimCount }));
mock.module('../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => {
        if (findUniqueError) throw findUniqueError;
        return row;
      },
      update: async () => ({}),
      updateMany,
    },
    workflowTransition: {
      findFirst: async (a: { where: { cause?: string } }) => {
        if (a.where.cause === 'task_fit_split_applied') return splitRow;
        if (a.where.cause) return chosenRow;
        if (latestPauseCause) return { cause: latestPauseCause, metadata: '{}' };
        const last = [...transitions].reverse().find((t) => t.toStatus === 'awaiting_question');
        return last ? { cause: last.cause, metadata: JSON.stringify(last.metadata) } : null;
      },
      create: async (a: { data: { cause: string; toStatus: string; metadata: string } }) => {
        if (failCreate) throw new Error('write failed');
        const meta = JSON.parse(a.data.metadata);
        if (holdReady && meta.state === 'ready' && meta.round === 1) {
          holdReady.reached();
          await holdReady.wait;
        }
        transitions.push({
          cause: a.data.cause,
          toStatus: a.data.toStatus,
          metadata: JSON.parse(a.data.metadata),
        });
        return {};
      },
    },
  },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const written: string[] = [];
mock.module('../workflow-file-utils', () => ({
  writeWorkflowFile: async (_id: number, _type: string, body: string) => void written.push(body),
  readWorkflowFile: async () => researchFile,
}));
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
const notify = mock(async () => undefined);
mock.module('../../communication/notification-service', () => ({
  notifyIntakeQuestionPending: notify,
}));
mock.module('../../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
}));
// The mode settings read the settings store, which costs seconds per call under this mock set.
mock.module('../workflow-mode-config', () => ({
  getModeSettings: async () => ({ mode: 'standard', includePlan: true }),
}));
let aiBehavior: (n: number) => Promise<{ content: string }> = async () => ({ content: '' });
const sendAIMessage = mock((_o: unknown) => aiBehavior(sendAIMessage.mock.calls.length));
// NOTE: The usage-context call (#2285) is answered apart so it shifts no call number below;
// screen-mock-usage-context.test.ts covers it.
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: (o: { messages: { content: string }[] }) =>
    o.messages[0].content.includes('```json usage-context')
      ? Promise.resolve({ content: '' })
      : sendAIMessage(o),
}));

const taskUpdates: { taskId: number; type: string }[] = [];
mock.module('../../communication/realtime-service', () => ({
  realtimeService: {
    sendTaskUpdate: (taskId: number, type: string) => void taskUpdates.push({ taskId, type }),
    broadcast: () => {},
  },
}));

const { settleCriteriaFromResearch } = await import('../research-criteria-review');

const fitBlock = (extra: string) =>
  `調査\n\`\`\`json task-fit\n{"plannedFiles":["rapitas-frontend/src/a.tsx"],"kinds":["screen"]${extra}}\n\`\`\``;
const goodMock = (n: number) =>
  '```json screen-mock\n' +
  JSON.stringify({
    summary: `案${n}の狙い`,
    html: `<!doctype html><html><body><p>案${n}</p></body></html>`,
  }) +
  '\n```';

beforeEach(() => {
  taskUpdates.length = 0;
  row = {
    id: 1913,
    title: '画面を変える',
    description: '説明',
    workflowStatus: 'research_done',
    acceptanceCriteria: ['条件1'],
    theme: { isDevelopment: true },
  };
  claimCount = 1;
  latestPauseCause = null;
  chosenRow = null;
  failCreate = false;
  holdReady = null;
  findUniqueError = null;
  splitRow = null;
  researchFile = null;
  written.length = 0;
  transitions.length = 0;
  for (const m of [updateMany, notify, sendAIMessage]) m.mockClear();
  aiBehavior = async (n) => ({ content: goodMock(n) });
});

describe('the open page is told when the mock question changes', () => {
  it('ready mocks send a task update after the question is saved', async () => {
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    expect(written.length).toBeGreaterThan(1);
    expect(
      taskUpdates.filter((u) => u.taskId === 1913 && u.type === 'task_updated').length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('a failed generation also sends a task update', async () => {
    aiBehavior = async () => {
      throw new Error('model down');
    };
    expect(await settleCriteriaFromResearch(1913, fitBlock(',"changesScreen":true'))).toBe(true);
    const failed = transitions.filter((t) => t.cause === 'screen_mock_question').pop();
    expect(failed?.metadata.state).toBe('failed');
    expect(taskUpdates.some((u) => u.taskId === 1913 && u.type === 'task_updated')).toBe(true);
  });
});
