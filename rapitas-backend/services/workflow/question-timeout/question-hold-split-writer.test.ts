/**
 * question-hold-split-writer.test
 *
 * The split writer (task-fit-split.ts) and a question hold (task 1654): the
 * parts of a task excluded ONLY by a question hold are not left excluded and
 * add no wait, while the parts of a task a human excluded wait for it instead
 * of copying the exclusion (2324). Mocks mirror
 * task-fit-split.test.ts.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
const ORIGINAL = 7;
let original: Row = {};
let nextId = 100;
const filed: Row[] = [];
let holdRow: Row | null = null;
const waits: [number, number[]][] = [];
const byId = (id: number) => (id === ORIGINAL ? original : filed.find((t) => t.id === id));

mock.module('../../../config', () => ({
  prisma: {
    task: {
      findUnique: async (a: { where: { id: number } }) => byId(a.where.id) ?? null,
      findFirst: async () => null,
      update: async (a: { where: { id: number }; data: Row }) => {
        Object.assign(byId(a.where.id) ?? {}, a.data);
        return {};
      },
    },
    // No research report, so the split carries no open decisions.
    workflowFile: { findFirst: async () => null },
    workflowTransition: {
      // The hold-family lookup filters by `cause in`; every other lookup is "not split yet".
      findFirst: async (a: { where?: { cause?: { in?: string[] } } }) =>
        a?.where?.cause?.in ? holdRow : null,
    },
  },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../transition-recorder', () => ({ recordTransition: async () => undefined }));
mock.module('../../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
}));
mock.module('../../task/task-mutations', () => ({
  createTask: async (_db: unknown, input: Row) => {
    const task = { id: nextId++, ...input };
    filed.push(task);
    return task;
  },
}));
mock.module('../../task/task-dependencies', () => ({
  setPrerequisites: async (id: number, ids: number[]) => {
    waits.push([id, ids]);
    return { ok: true, ids };
  },
}));

const { runTaskFitSplit } = await import('../task-fit/auto-split/task-fit-split');
const { buildSplitParts } = await import('../task-fit/auto-split/task-fit-split-parts');
const { groupPurposes } = await import('../task-fit/auto-split/task-fit-measure');

const purpose = (id: string) => ({
  id,
  title: `${id}の目的`,
  scope: `${id}の範囲`,
  files: [`rapitas-backend/services/${id}/x.ts`],
  acceptanceCriteria: [`${id} が通る`],
  dependsOn: [] as string[],
});
const parts = () => {
  const ps = [purpose('a'), purpose('b')];
  return buildSplitParts({ plannedFiles: [], purposes: ps }, groupPurposes(ps)).parts;
};

beforeEach(() => {
  original = {
    id: ORIGINAL,
    description: '元の説明',
    acceptanceCriteria: JSON.stringify(['a が通る', 'b が通る']),
    themeId: 3,
    priority: 'high',
    projectId: 9,
    workspaceId: 4,
    autoRunExcluded: true,
  };
  nextId = 100;
  filed.length = 0;
  holdRow = null;
  waits.length = 0;
});

describe('task-fit-split and a question hold', () => {
  it.each([
    ['an active question hold only', 'question_held_no_recommendation', false],
    ['a human (no hold row)', null, true],
    ['a human who took the hold over (expired)', 'question_hold_expired', true],
  ])('a parent excluded by %s (hold row %s) → parts wait for it: %s', async (_who, cause, wait) => {
    holdRow = cause ? { id: 1, cause, createdAt: new Date(), metadata: '{}' } : null;
    await runTaskFitSplit(ORIGINAL, parts());
    expect(filed.map((t) => t.autoRunExcluded)).toEqual([false]);
    expect(waits).toEqual(wait ? [[100, [ORIGINAL]]] : []);
  });
});
