/**
 * conflict-union.test
 *
 * Boundary row 6 of task 1939: a PR whose only conflict is a `merge=union` file
 * (ci-gate-tests.txt — conflicting to GitHub, clean to local git) reaches the REAL
 * handleMergeConflict → fileConflictResolutionTask, and the filed instruction tells the
 * agent to merge the base and push. Only gh/git reads, the DB and the notifier are fake.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
let created: Record<string, unknown>[] = [];
mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: { count: async () => 0 },
    gitHubPullRequest: {
      findFirst: async () => ({
        title: 'add gate test',
        headBranch: 'feature/t1926-x',
        baseBranch: 'develop',
      }),
    },
    task: {
      findUnique: async () => ({ themeId: 7 }),
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: 4242 };
      },
    },
  },
}));
mock.module('../../github/git-exec', () => ({
  runGitCommand: async () => 'abc123\trefs/heads/x', // both branches exist on origin
}));
mock.module('../auto-merge-checks', () => ({ readMergeState: async () => 'DIRTY' }));
mock.module('../auto-merge-exhaustion', () => ({ markExhausted: async () => {} }));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));

const { handleMergeConflict } = await import('./conflict');
const { buildConflictInstruction } = await import('../../github/conflict-instruction');

const candidate = {
  taskId: 1926,
  prNumber: 2114,
  integrationId: 1,
  cwd: 'C:/wt',
  baseBranch: 'develop',
  taskTitle: 't',
} as never;

beforeEach(() => {
  created = [];
});

describe('conflict-union', () => {
  test('conflict-union: union-only conflict files a task whose instruction includes merge and push', async () => {
    const marks: string[] = [];
    const handled = await handleMergeConflict(candidate, 'not mergeable', async (_id, cause) => {
      marks.push(cause);
    });
    expect(handled).toBe(true);
    expect(created).toHaveLength(1);
    const text = String(created[0].description);
    expect(text).toContain('git merge origin/develop');
    expect(text).toContain('git push origin feature/t1926-x');
    expect(text).toContain('merge=union');
    expect(text).toContain('ci-gate-tests.txt');
    expect(marks).toEqual(['auto_merge_conflict_filed']);
  });

  test('buildConflictInstruction: a clean local merge is not a reason to stop without pushing', () => {
    const text = buildConflictInstruction({
      prNumber: 9,
      title: 't',
      baseBranch: 'develop',
      headBranch: 'feature/x',
    });
    expect(text).toContain('競合なしに合流しても');
    expect(text).toContain('git push origin feature/x まで行って');
    expect(text.indexOf('git merge origin/develop')).toBeLessThan(
      text.indexOf('git push origin feature/x'),
    );
  });

  test('buildConflictInstruction: 一致0件の検索は件数で書くと指示する', () => {
    const text = buildConflictInstruction({
      prNumber: 9,
      title: 't',
      baseBranch: 'develop',
      headBranch: 'feature/x',
    });
    expect(text).toContain('一致が0件だった検索(grep など)の終了コードを書かず、件数で書いて');
    expect(text).toContain('変更不要: 競合解消は PR ブランチへ push 済み');
  });

  test('conflict-union: 起票した指示文に件数で書く指示が入る', async () => {
    await handleMergeConflict(candidate, 'not mergeable', async () => {});
    expect(String(created[0].description)).toContain('終了コードを書かず、件数で書いて');
  });
});
