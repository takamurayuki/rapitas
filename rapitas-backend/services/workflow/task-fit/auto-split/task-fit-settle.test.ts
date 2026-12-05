/**
 * task-fit-settle.test
 *
 * A dependency dropped for closing a cycle stays on record when the split
 * waits for an answer (#1614, R3): the question keeps it, and the split filed
 * after the answer records it.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const ORIGINAL = 7;
let original: Row = {};
let nextId = 100;
const filed: Row[] = [];
const byId = (id: number) => (id === ORIGINAL ? original : filed.find((t) => t.id === id));
mock.module('../../../../config', () => ({
  prisma: {
    task: {
      findUnique: async (a: { where: { id: number } }) => byId(a.where.id) ?? null,
      findFirst: async (a: { where: { description: { contains: string } } }) =>
        filed.find((t) => String(t.description).includes(a.where.description.contains)) ?? null,
      update: async (a: { where: { id: number }; data: Row }) => {
        Object.assign(byId(a.where.id) ?? {}, a.data);
        return {};
      },
    },
    workflowFile: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => null },
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const recordTransition = mock(async (_p: { cause: string; metadata: Row }) => undefined);
mock.module('../../transition-recorder', () => ({ recordTransition }));
mock.module('../../../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
}));
mock.module('../../../task/task-mutations', () => ({
  createTask: async (_db: unknown, input: Row) => {
    const task = { id: nextId++, ...input };
    filed.push(task);
    return task;
  },
}));
mock.module('../../../task/task-dependencies', () => ({
  setPrerequisites: async (_id: number, ids: number[]) => ({ ok: true, ids }),
}));

const { settleByPurpose, applyDeferredAnswer } = await import('./task-fit-settle');
const { judgeAutoSplit } = await import('./task-fit-split-judge');
const { extractTaskFit } = await import('../task-fit');
import type { StoredTaskFit } from '../task-fit-apply';

const purpose = (id: string, dependsOn: string[]) => ({
  id,
  title: `${id}の目的`,
  scope: id,
  files: [`rapitas-backend/services/${id}/x.ts`],
  acceptanceCriteria: [`${id} が通る`],
  dependsOn,
});
const cyclic = () =>
  extractTaskFit(
    '```json task-fit\n' +
      JSON.stringify({
        plannedFiles: ['rapitas-backend/services/a/x.ts'],
        purposes: [purpose('a', ['b']), purpose('b', ['a'])],
        openDecisions: [],
      }) +
      '\n```',
  )!;
const appliedMeta = () =>
  recordTransition.mock.calls.find((c) => c[0].cause === 'task_fit_split_applied')?.[0].metadata;

beforeEach(() => {
  original = { id: ORIGINAL, description: '元', acceptanceCriteria: '["a が通る","b が通る"]' };
  nextId = 100;
  filed.length = 0;
  recordTransition.mockClear();
});

describe('dropped dependencies across the answer', () => {
  it('keeps them in the question and records them after the answer', async () => {
    const fit = cyclic();
    const auto = await judgeAutoSplit(ORIGINAL, '元', fit);
    let stored: StoredTaskFit | null = null;
    const stopped = await settleByPurpose(
      { taskId: ORIGINAL, fit, auto, revise: true, system: false },
      {
        adoptRewrite: async () => {},
        ask: async (_shown, s) => {
          stored = s;
        },
      },
    );
    expect(stopped).toBe(true);
    expect(stored!.droppedDependencies).toEqual([{ from: 'a', to: 'b' }]);
    await applyDeferredAnswer(ORIGINAL, stored!, [], async () => false);
    expect(appliedMeta()).toMatchObject({ droppedDependencies: [{ from: 'a', to: 'b' }] });
  });

  it('records them when a failed split is retried from the answer', async () => {
    const { applyTaskFitSelections } = await import('../task-fit-apply');
    const stored = {
      split: (await judgeAutoSplit(ORIGINAL, '元', cyclic())).parts,
      openDecisions: [],
      mode: 'retry' as const,
      droppedDependencies: [{ from: 'a', to: 'b' }],
    };
    await applyTaskFitSelections(ORIGINAL, stored, [{ questionId: 'split', selectedKey: 'split' }]);
    expect(appliedMeta()).toMatchObject({ droppedDependencies: [{ from: 'a', to: 'b' }] });
  });
});
