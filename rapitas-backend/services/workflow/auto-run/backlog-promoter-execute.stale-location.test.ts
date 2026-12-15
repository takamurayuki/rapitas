/**
 * backlog-promoter-execute.stale-location.test
 *
 * The production promotion path asks the location check before it creates a
 * task, and creates none when the concern's file is gone.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const CONCERN = {
  id: 501,
  title: '閉じる操作が検査の状態を二重に読む',
  detail: '対象箇所: src/app/tasks/OldPanel.tsx',
  location: 'src/app/tasks/OldPanel.tsx',
  source: 'adversarial_review_out_of_criteria',
  originTaskId: 1880,
  themeId: 1,
  createdAt: new Date('2026-12-10T00:00:00Z'),
};

const convertConcernToTask = mock(async () => 9001 as number | null);
const markConcernResolved = mock(async () => true);
const retire = mock(async () => false);

mock.module('../../../config/database', () => ({
  prisma: {
    knowledgeEntry: { findUnique: async () => ({ validationStatus: null }) },
    task: { update: async () => ({}) },
  },
}));
// Spread the real exports: modules further down the graph import others of them.
const realBacklog = await import('../../memory/concern-backlog-service');
mock.module('../../memory/concern-backlog-service', () => ({
  ...realBacklog,
  listConcerns: async () => [],
  getConcern: async () => CONCERN,
  convertConcernToTask,
  markConcernResolved,
}));
mock.module('./concern-location-staleness', () => ({ retireConcernIfLocationGone: retire }));
mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../decision-ledger', () => ({ recordFilingDecision: async () => {} }));

const { promoteConcern } = await import('./backlog-promoter-execute');

describe('promoteConcern asks the location check before it creates a task', () => {
  beforeEach(() => {
    convertConcernToTask.mockClear();
    markConcernResolved.mockClear();
    retire.mockClear();
  });

  test('retired → no task', async () => {
    retire.mockResolvedValueOnce(true);
    const created = await promoteConcern(1, { id: 501, severity: 'high', title: CONCERN.title });
    expect(created).toBe(false);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire.mock.calls[0]).toEqual([1, CONCERN]);
    expect(convertConcernToTask).not.toHaveBeenCalled();
  });

  test('not retired → promoted as before', async () => {
    retire.mockResolvedValueOnce(false);
    const created = await promoteConcern(1, { id: 501, severity: 'high', title: CONCERN.title });
    expect(created).toBe(true);
    expect(convertConcernToTask).toHaveBeenCalledWith(501);
  });
});
