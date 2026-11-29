/**
 * intake-gate.enrich-cap.test
 *
 * 2026-11-28: task 1602 was filed with nine acceptance criteria and the intake
 * enrichment left six, with no record. The person's items are never cut, and a
 * derived item that does not fit under the cap is recorded and announced.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const NINE = Array.from({ length: 9 }, (_, i) => `条件${i + 1}`);

const task = () => ({
  id: 1,
  title: 'Nine criteria',
  description: 'short',
  goals: null,
  constraints: null,
  acceptanceCriteria: JSON.stringify(NINE),
  workflowStatus: 'draft',
  status: 'todo',
  haltReason: null,
  juryRunId: null,
});

type Args = Record<string, unknown>;
const taskFindUnique = mock(async () => task());
const taskUpdateMany = mock(async (_a: Args) => ({ count: 1 }));
const recordTransition = mock(async (_p: Args) => undefined);
const createNotification = mock(async (_p: Args) => undefined as unknown);
let derived = { goals: [] as string[], constraints: [] as string[], acceptanceCriteria: ['導出1'] };

mock.module('../../config', () => ({
  prisma: {
    task: {
      findUnique: taskFindUnique,
      update: async () => ({}),
      updateMany: taskUpdateMany,
      findMany: async () => [],
    },
    workflowTransition: { findFirst: async () => null },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../workflow/workflow-file-utils', () => ({
  resolveWorkflowDir: async () => ({ dir: '/wf/1' }),
  readWorkflowFile: async () => null,
  writeWorkflowFile: async () => '/wf/1/question.md',
}));
mock.module('../workflow/transition-recorder', () => ({ recordTransition }));
mock.module('../task/task-spec-deriver', () => ({
  deriveTaskSpec: async () => ({ spec: derived, source: 'ai' }),
  generateIntakeQuestions: async () => [],
}));
mock.module('../communication/notification-service', () => ({
  createNotification,
  notifyIntakeQuestionPending: async () => ({ id: 1 }),
}));
mock.module('./intake-criteria-check', () => ({
  applyCriteriaRuleFixes: async () => [],
  CRITERIA_AUTO_FIXED_CAUSE: 'criteria_auto_fixed',
}));

const { ensureIntakeReady } = await import('./intake-gate');

const enrichedRecord = () =>
  recordTransition.mock.calls.map((c) => c[0]).find((p) => p.cause === 'intake_enriched');

const DROPPED = [{ field: 'acceptanceCriteria', item: '導出1', reason: expect.any(String) }];

beforeEach(() => {
  taskUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  recordTransition.mockClear();
  createNotification.mockReset().mockResolvedValue(undefined);
  derived = { goals: ['導出ゴール'], constraints: [], acceptanceCriteria: ['導出1'] };
  delete process.env.RAPITAS_INTAKE_ASK_WHEN_AMBIGUOUS;
});

describe('enrichment of a task with more criteria than the cap', () => {
  it('saves all nine, and records and announces what was left out', async () => {
    expect((await ensureIntakeReady(1)).status).toBe('ready');
    const data = taskUpdateMany.mock.calls[0][0].data as { acceptanceCriteria: string };
    expect(JSON.parse(data.acceptanceCriteria)).toEqual(NINE);
    expect(enrichedRecord()?.metadata).toMatchObject({ acceptanceCriteria: 9, dropped: DROPPED });
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification.mock.calls[0][0]).toMatchObject({ type: 'system' });
  });

  it('records a drop even when nothing was added, without writing the task', async () => {
    derived = { goals: [], constraints: [], acceptanceCriteria: ['導出1'] };
    await ensureIntakeReady(1);
    expect(taskUpdateMany).not.toHaveBeenCalled();
    expect(enrichedRecord()?.metadata).toMatchObject({ dropped: DROPPED });
    expect(createNotification).toHaveBeenCalledTimes(1);
  });

  it('records nothing when the write is refused', async () => {
    taskUpdateMany.mockResolvedValue({ count: 0 });
    await ensureIntakeReady(1);
    expect(enrichedRecord()).toBeUndefined();
  });

  it('goes on when the notification fails', async () => {
    createNotification.mockRejectedValue(new Error('notification down'));
    expect((await ensureIntakeReady(1)).status).toBe('ready');
  });
});
