/**
 * concern-backlog-submit.review-snapshot.test
 *
 * The review's post-filter entry files an out-of-criteria finding with a
 * snapshot of the cited lines; other sources get none. DB and worktree are
 * replaced.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

const worktree = mkdtempSync(join(tmpdir(), 'cite-submit-'));
mkdirSync(join(worktree, 'src'));
writeFileSync(join(worktree, 'src', 'a.ts'), 'const a = 1;\n');
afterAll(() => rmSync(worktree, { recursive: true, force: true }));

let onCreate: (tags: string[]) => void = () => {};
const created: string[][] = [];

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: async () => {},
  prisma: {
    agentSession: { findFirst: async () => ({ worktreePath: worktree, branchName: 'b' }) },
    knowledgeEntry: {
      findMany: async () => [],
      create: async (args: { data: { tags: string } }) => {
        const tags = JSON.parse(args.data.tags) as string[];
        created.push(tags);
        onCreate(tags);
        return { id: 1 };
      },
    },
    task: { findUnique: async () => null },
    theme: { findFirst: async () => null },
  },
}));

const { applyReviewPostFilters } = await import('../agents/verification/review-post-filters');
const { submitConcern } = await import('./concern-backlog-submit');

describe('citation snapshot at filing', () => {
  beforeEach(() => {
    created.length = 0;
  });

  test('範囲外指摘の起票に引用行の写しが付く', async () => {
    const filed = new Promise<string[]>((resolve) => {
      onCreate = resolve;
    });
    const finding = {
      severity: 'major' as const,
      gating: true,
      summary: '境界の扱いが違う',
      evidence: 'src/a.ts:1 const a = 1;',
    };
    await applyReviewPostFilters(
      {
        verdict: 'fail',
        severity: 70,
        reasons: ['境界の扱いが違う'],
        findings: [finding],
      } as unknown as Parameters<typeof applyReviewPostFilters>[0],
      {
        taskId: 2200,
        themeId: 1,
        worktreePath: worktree,
        planContent: null,
        changedFiles: ['src/a.ts'],
        criteriaCount: 1,
      } as unknown as Parameters<typeof applyReviewPostFilters>[1],
    );
    const tags = await filed;
    expect(tags).toContain('source:adversarial_review_out_of_criteria');
    expect(tags.filter((t) => /^cite:[0-9a-f]{64}:\d+:src\/a\.ts$/.test(t))).toHaveLength(1);
  });

  test('他の出所の起票には写しを付けない', async () => {
    await submitConcern({
      title: '別の出所',
      detail: 'd',
      location: 'src/a.ts:1',
      originTaskId: 2200,
      themeId: 1,
      source: 'adversarial_review_follow_up',
      dedupKey: 'other-source',
    });
    expect(created).toHaveLength(1);
    expect(created[0].some((t) => t.startsWith('cite:'))).toBe(false);
  });
});
