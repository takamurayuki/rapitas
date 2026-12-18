/**
 * concern-backlog-spec-seed.test
 *
 * Proves the production entrance: convertConcernToTask hands the concern's
 * location to the spec seeding, so the failing test's path reaches createTask.
 */
import { describe, it, expect, mock } from 'bun:test';

const mockFindFirst = mock(() => Promise.resolve(null as Record<string, unknown> | null));
const mockCreateTask = mock((_p: unknown, _i: Record<string, unknown>) =>
  Promise.resolve({ id: 100 }),
);

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    knowledgeEntry: { findFirst: mockFindFirst, update: mock(() => Promise.resolve({})) },
    theme: {
      findFirst: mock(() => Promise.resolve(null)),
      findMany: mock(() => Promise.resolve([])),
    },
    task: { findUnique: mock(() => Promise.resolve(null)) },
    gitHubIssue: { findMany: mock(() => Promise.resolve([])) },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, debug() {}, warn() {}, error() {} }),
}));
mock.module('../task/task-mutations', () => ({ createTask: mockCreateTask }));
mock.module('./concern-relevance-check', () => ({
  checkConcernStillRelevant: mock(() => Promise.resolve(null)),
}));

import { missingRequiredSpec } from '../task/task-spec-requirements';
import { checkSpecQuality } from '../intake/spec-quality-checker';

const { convertConcernToTask } = await import('./concern-backlog-service');

describe('convertConcernToTask', () => {
  it('convertConcernToTask seeds the failing test path into acceptanceCriteria', async () => {
    mockFindFirst.mockResolvedValue({
      id: 1,
      title: '既存テスト失敗: foo/bar.test.ts',
      content: 'fails',
      category: 'bug',
      tags: '["severity:high","source:verification-triage","loc:foo/bar.test.ts:42"]',
      sourceId: 'open',
      themeId: 5,
      taskId: null,
      createdAt: new Date(),
    });

    await convertConcernToTask(1);

    const input = mockCreateTask.mock.calls[0][1];
    expect(JSON.stringify(input.acceptanceCriteria)).toContain('`foo/bar.test.ts` が通る');
    // The weakening ban reaches createTask too, one assertion per banned way.
    const constraints = JSON.stringify(input.constraints);
    for (const word of ['skip', '除外', '期待値の削除', '上限時間の延長だけ']) {
      expect(constraints).toContain(word);
    }
    // The verifier judges the criteria, so the ban must arrive there as well.
    const bans = (input.acceptanceCriteria as string[]).filter((c) =>
      c.includes('テストを弱めて通さない'),
    );
    expect(bans).toHaveLength(1);
    for (const word of ['skip', '除外', '期待値の削除', '上限時間の延長だけ']) {
      expect(bans[0]).toContain(word);
    }
    // The intake judges, fed what createTask was actually given.
    const stored = {
      goals: JSON.stringify(input.goals),
      constraints: JSON.stringify(input.constraints),
      acceptanceCriteria: JSON.stringify(input.acceptanceCriteria),
    };
    expect(missingRequiredSpec({ ...stored, userAcceptanceChecks: null })).toEqual([]);
    expect(checkSpecQuality({ description: null, ...stored }).isAdequate).toBe(true);
  });
});
