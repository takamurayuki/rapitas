/**
 * subtask-splitter-boundary.test
 *
 * Entry E6: the subtask split filed after a plan is saved copies the parent's
 * `## 境界の表` into each subtask's description (#1936).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const created: Array<{ data: { description: string; acceptanceCriteria?: string } }> = [];
let parentDescription: string | null = null;
const prismaMock = {
  task: {
    create: async (a: { data: { description: string; acceptanceCriteria?: string } }) => {
      created.push(a);
      return { id: 200 + created.length };
    },
    update: async () => ({}),
  },
};
mock.module('../../config/database', () => ({ prisma: prismaMock }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../communication/realtime-service', () => ({
  realtimeService: { broadcast: () => {} },
}));
mock.module('fs/promises', () => ({ mkdir: async () => {}, writeFile: async () => {} }));
mock.module('./workflow-paths', () => ({ getTaskWorkflowDir: () => 'wf-test-dir' }));
mock.module('../task/task-resolver', () => ({
  resolveTaskWithThemeAndCategory: async () => ({
    id: 7,
    description: parentDescription,
    themeId: null,
    priority: 'high',
    theme: null,
  }),
}));
mock.module('../tenancy/parent-workspace', () => ({ inheritWorkspace: () => ({}) }));

const { createSubtasksFromPlan } = await import('./subtask-splitter');

const TABLE = '## 境界の表\n| 場合 | 結果 |\n| --- | --- |\n| A行 | a結果 |\n| B行 | b結果 |';
const analysis = {
  shouldSplit: true,
  reason: 'test',
  metrics: { fileCount: 9, checklistItems: 10, estimatedLines: 600, independentGroups: 3 },
  subtasks: [
    {
      order: 1,
      title: '部1',
      instructions: ['やる'],
      scope: ['a/b.ts'],
      constraints: [],
      parallelizable: false,
      acceptanceCriteria: ['通る'],
      estimatedFiles: 1,
      dependsOn: [],
    },
  ],
} as unknown as Parameters<typeof createSubtasksFromPlan>[1];

beforeEach(() => {
  created.length = 0;
});

describe('subtask split inherits the parent boundary table', () => {
  it('entry E6: split child description includes the parent table', async () => {
    parentDescription = `親の説明\n\n${TABLE}`;
    const result = await createSubtasksFromPlan(7, analysis);
    expect(result.error).toBeUndefined();
    const description = created[0].data.description;
    expect(description).toContain('## 境界の表（元のタスク #7 から引き継ぎ）');
    expect(description).toContain('| A行 | a結果 |');
    expect(description).toContain('| B行 | b結果 |');
    expect(JSON.parse(created[0].data.acceptanceCriteria ?? '[]')).toEqual([
      '通る',
      '境界の表の各行をテストで固定する',
    ]);
  });

  it('a parent without a table or with no description files the subtask as before', async () => {
    for (const d of ['表の無い説明', null]) {
      parentDescription = d;
      created.length = 0;
      await createSubtasksFromPlan(7, analysis);
      expect(created[0].data.description).not.toContain('境界の表');
    }
  });

  it.each([
    ['planned criteria present', ['通る'], ['通る', '境界の表の各行をテストで固定する']],
    ['planned criteria empty', [], ['境界の表の各行をテストで固定する']],
    [
      'criterion already present',
      ['境界の表の各行をテストで固定する'],
      ['境界の表の各行をテストで固定する'],
    ],
  ])('entry E6 criteria column: %s', async (_name, planned, expected) => {
    parentDescription = `親\n\n${TABLE}`;
    const withCriteria = {
      ...analysis,
      subtasks: [{ ...analysis.subtasks[0], acceptanceCriteria: planned }],
    } as unknown as typeof analysis;
    await createSubtasksFromPlan(7, withCriteria);
    expect(JSON.parse(created[0].data.acceptanceCriteria ?? 'null')).toEqual(expected);
  });

  it('no table: the criteria column is not written', async () => {
    parentDescription = '表の無い説明';
    await createSubtasksFromPlan(7, analysis);
    expect(created[0].data.acceptanceCriteria).toBeUndefined();
  });
});
