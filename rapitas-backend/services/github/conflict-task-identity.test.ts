/**
 * conflict-task-identity ユニットテスト（#1856）
 *
 * 競合解消タスクの見分け方の境界と、起票関数が作る行がその判定を満たすことを確かめる。
 */
import { describe, expect, mock, test } from 'bun:test';

const written: { title?: string; githubPrId?: number }[] = [];

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('./git-exec', () => ({
  runGitCommand: () => Promise.resolve('abc123\trefs/heads/x'),
}));
mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findFirst: () => Promise.resolve(null),
      create: ({ data }: { data: { title: string; githubPrId: number } }) => {
        written.push(data);
        return Promise.resolve({ id: 1 });
      },
    },
  },
}));

const { isConflictResolutionTask } = await import('./conflict-task-identity');
const { fileConflictResolutionTask } = await import('./conflict-task');

describe('isConflictResolutionTask', () => {
  test('番号が一致する題名は対象', () => {
    expect(isConflictResolutionTask({ title: 'PR #12 の競合を解消', githubPrId: 12 })).toBe(true);
  });

  test.each([
    ['題名が空', { title: '', githubPrId: 12 }],
    ['題名が null', { title: null, githubPrId: 12 }],
    ['題名が未設定', { githubPrId: 12 }],
    ['番号が null', { title: 'PR #12 の競合を解消', githubPrId: null }],
    ['番号が未設定', { title: 'PR #12 の競合を解消' }],
  ])('題名か番号が欠ければ対象外: %s', (_name, task) => {
    expect(isConflictResolutionTask(task)).toBe(false);
  });

  test.each([
    ['題名の番号が長い', { title: 'PR #12 の競合を解消', githubPrId: 1 }],
    ['題名の番号が短い', { title: 'PR #1 の競合を解消', githubPrId: 12 }],
    ['後ろに文字が続く', { title: 'PR #12 の競合を解消する手順を書く', githubPrId: 12 }],
    ['前に文字がある', { title: '再: PR #12 の競合を解消', githubPrId: 12 }],
  ])('番号違いと後ろに続く題名は対象外: %s', (_name, task) => {
    expect(isConflictResolutionTask(task)).toBe(false);
  });

  test.each(['PR #１２ の競合を解消', 'PR ＃12 の競合を解消', 'ＰＲ #12 の競合を解消'])(
    '全角の題名は対象外: %s',
    (title) => {
      expect(isConflictResolutionTask({ title, githubPrId: 12 })).toBe(false);
    },
  );

  test('起票したタスクは判定を満たす', async () => {
    const pr = { prNumber: 12, title: 'X', baseBranch: 'develop', headBranch: 'feat/x' };
    await fileConflictResolutionTask(pr, '/cwd', 1);
    expect(written).toHaveLength(1);
    expect(isConflictResolutionTask(written[0]!)).toBe(true);
  });
});
