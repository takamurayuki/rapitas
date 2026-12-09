/**
 * ci-repair-publish — PR がマージ済みの回 テスト
 *
 * CI の修正の公開の時点で PR がマージ済みなら、push もブロックもせず完了の扱いに
 * 引き渡し、開いた PR のブランチが読めないだけなら従来どおり止めることを固定する
 * （task 1863、境界の表5・6行目。1859 はマージで消えたブランチを読めずに blocked になった）。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../../config', () => ({ prisma: {}, createLogger: () => noop, logger: noop }));

const { fakeDeps, makeRepo } = await import('./ci-repair-publish.fixture');
const { pushCiRepairFixIfDue, publishCiRepairFixBeforeVerify } =
  await import('./ci-repair-publish');

type Settled = 'not_merged' | 'handed_off' | 'incomplete';
let blocked: string[] = [];

/** Fake deps whose settle answers `answers` in order (the last one repeats). */
function arrange(answers: Settled[], over: Parameters<typeof makeRepo>[0] = {}) {
  const repo = makeRepo(over);
  let calls = 0;
  const settleMergedPr = mock(
    async (_taskId: number) => answers[Math.min(calls++, answers.length - 1)]!,
  );
  const deps = {
    ...fakeDeps(repo),
    settleMergedPr,
    block: async (_id: number, reason: string) => void blocked.push(reason),
  };
  return { repo, deps, settleMergedPr };
}

beforeEach(() => {
  blocked = [];
});

describe('公開の入口', () => {
  test('マージ済みならブロックせず引き渡す', async () => {
    const { repo, deps } = arrange(['handed_off']);
    // 1859: the local PR row already reads merged, so no publish target resolves.
    deps.resolveTarget = async () => null;

    expect(await publishCiRepairFixBeforeVerify(1, deps)).toBe(false);
    expect((await pushCiRepairFixIfDue(1, deps)).outcome).toBe('pr_merged');
    expect(repo.pushAttempts).toBe(0);
    expect(blocked).toEqual([]);
    expect(repo.records.map((r) => r.cause)).toEqual([]);
  });

  test('引き渡しが途中で止まってもブロックしない', async () => {
    const { repo, deps } = arrange(['incomplete'], { fetchFails: true });

    expect(await publishCiRepairFixBeforeVerify(1, deps)).toBe(false);
    expect(repo.pushAttempts).toBe(0);
    expect(blocked).toEqual([]);
  });

  test('停止された回は引き渡さない', async () => {
    const { deps, settleMergedPr } = arrange(['handed_off'], { cancelled: [true] });

    expect((await pushCiRepairFixIfDue(1, deps)).outcome).toBe('canceled');
    expect(settleMergedPr).not.toHaveBeenCalled();
  });
});

describe('公開の失敗の後', () => {
  test('開いた PR の読めないブランチは従来どおり止める', async () => {
    const { deps, settleMergedPr } = arrange(['not_merged'], { fetchFails: true });

    expect(await publishCiRepairFixBeforeVerify(1, deps)).toBe(false);
    expect(settleMergedPr.mock.calls.length).toBeGreaterThan(0);
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toContain('git_unreadable');
  });

  test('公開失敗後のマージ確認で引き渡す', async () => {
    // The merge lands while the publication is running: open at the entry, merged afterwards.
    const { deps } = arrange(['not_merged', 'handed_off'], { fetchFails: true });

    expect((await pushCiRepairFixIfDue(1, deps)).outcome).toBe('pr_merged');
    expect(blocked).toEqual([]);
  });

  test('例外で終わった公開もマージ済みなら引き渡す', async () => {
    const { deps } = arrange(['not_merged', 'handed_off']);
    deps.resolveTarget = async () => {
      throw new Error('worktree vanished');
    };

    expect(await publishCiRepairFixBeforeVerify(1, deps)).toBe(false);
    expect(blocked).toEqual([]);
  });

  test('マージ確認が例外でも従来どおり止める', async () => {
    const { deps } = arrange(['not_merged'], { fetchFails: true });
    deps.settleMergedPr = mock(async () => {
      throw new Error('gh down');
    });

    expect(await publishCiRepairFixBeforeVerify(1, deps)).toBe(false);
    expect(blocked).toHaveLength(1);
  });
});
