/**
 * auto-merge-inherited-hold テスト
 *
 * 本線由来の赤で保留した head は、本線が緑に戻っても CI の修正に回さず、PR ブランチに
 * 本線を取り込んで検査をやり直すことを、handleCiFailure を通して固定する（task 1863、
 * 1859 / PR #2030 の経過）。保留していない検査と新しい head の失敗は従来どおり修正する。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const CHECK = 'Check Frontend';
const HOLD = 'auto_merge_ci_inherited_hold';
const UPDATE = 'auto_merge_update_branch_attempted';

type Row = { cause: string; metadata: string; createdAt: Date };
const world = {
  rows: [] as Row[],
  head: 'sha-held' as string | null,
  mergeState: 'BLOCKED',
  behind: 3 as number | null,
  updateOk: true,
  baseFailing: new Set<string>(),
  rowsUnreadable: false,
};

const updatePrBranch = mock(async () => world.updateOk);
const readHeadSha = mock(async () => world.head);
mock.module('./auto-merge-checks', () => ({
  readPrState: async () => 'open',
  readMergeState: async () => world.mergeState,
  readHeadSha,
  updatePrBranch,
  readPrChecks: async () => [],
  ghPath: () => 'gh',
}));
mock.module('./ci-repair-round/no-diff-recovery/github', () => ({
  readBehindBy: async () => world.behind,
  readRunState: async () => null,
  rerunFailedJobs: async () => false,
}));
mock.module('./auto-merge-ci-attribution', () => ({
  readBaseFailingJobs: async () => world.baseFailing,
  splitInheritedFailures: (failed: string[], base: Set<string>) => ({
    inherited: failed.filter((n) => base.has(n)),
    own: failed.filter((n) => !base.has(n)),
  }),
}));
const attemptCiRepair = mock(async (_taskId: number, _checks: string[]) => ({
  bounced: true,
  attempt: 1,
}));
mock.module('./ci-self-repair', () => ({ attemptCiRepair, CI_REPAIR_CAUSE: 'ci_repair' }));
mock.module('./auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: async () => {},
  decideTerminalState: async () => ({ skip: false }),
}));
const notify = mock(async (_n: { type: string }) => {});
mock.module('./auto-merge-notify', () => ({ notify }));
mock.module('./transition-recorder', () => ({
  recordTransition: async (i: { cause: string; metadata?: object }) => {
    world.rows.push({
      cause: i.cause,
      metadata: JSON.stringify(i.metadata ?? {}),
      createdAt: new Date(),
    });
  },
}));
mock.module('./self-verify-miss', () => ({ recordSelfVerifyMiss: async () => {} }));
type Where = { cause?: string | { in: string[] } };
const matching = (where: Where) =>
  world.rows.filter((r) =>
    typeof where.cause === 'string'
      ? r.cause === where.cause
      : (where.cause?.in.includes(r.cause) ?? true),
  );
mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findMany: async (a: { where: Where }) => {
        if (world.rowsUnreadable) throw new Error('db down');
        return matching(a.where);
      },
      findFirst: async (a: { where: Where }) => matching(a.where).at(-1) ?? null,
    },
    task: { findUnique: async () => ({ workflowStatus: 'verify_done' }) },
  },
}));
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

const { handleCiFailure } = await import('./auto-merge-ci-failure');

const candidate = {
  taskId: 1859,
  taskTitle: 't',
  prNumber: 2030,
  baseBranch: 'develop',
  cwd: '/repo',
  threshold: 0,
  completedAt: new Date(),
  mode: 'merge' as const,
  integrationId: 1,
  repository: 'owner/repo' as never,
};
const conflict = mock(async () => false);
const run = (failed: string[] = [CHECK]) => handleCiFailure(candidate, failed, conflict);

function seed(cause: string, meta: object, ageMs = 60 * 60_000): void {
  world.rows.push({
    cause,
    metadata: JSON.stringify(meta),
    createdAt: new Date(Date.now() - ageMs),
  });
}
const held = (inherited: string[] = [CHECK], headSha = 'sha-held') =>
  seed(HOLD, { headSha, inherited });
const rowsOf = (cause: string) =>
  world.rows.filter((r) => r.cause === cause).map((r) => JSON.parse(r.metadata));

beforeEach(() => {
  Object.assign(world, {
    rows: [],
    head: 'sha-held',
    mergeState: 'BLOCKED',
    behind: 3,
    updateOk: true,
    baseFailing: new Set<string>(),
    rowsUnreadable: false,
  });
  for (const m of [updatePrBranch, readHeadSha, attemptCiRepair, notify, conflict]) m.mockClear();
});

describe('境界の表', () => {
  test('本線が赤の間は保留のまま修正しない', async () => {
    held();
    world.baseFailing = new Set([CHECK]);
    world.mergeState = 'BEHIND';

    await run();

    expect(updatePrBranch).not.toHaveBeenCalled();
    expect(attemptCiRepair).not.toHaveBeenCalled();
  });

  test('保留した検査の一部だけが緑に戻っても保留のまま', async () => {
    held([CHECK, 'Lint Code']);
    world.baseFailing = new Set(['Lint Code']);

    await run([CHECK, 'Lint Code']);

    expect(updatePrBranch).not.toHaveBeenCalled();
    expect(attemptCiRepair).not.toHaveBeenCalled();
  });

  test('1859の経過では修正せず検査をやり直す', async () => {
    world.baseFailing = new Set([CHECK]);
    await run();
    world.baseFailing = new Set();

    await run();

    expect(attemptCiRepair).not.toHaveBeenCalled();
    expect(updatePrBranch).toHaveBeenCalledTimes(1);
    expect(rowsOf(UPDATE)).toEqual([{ headSha: 'sha-held', ok: true, prNumber: 2030 }]);
  });

  test('新しい head の自前の失敗は修正する', async () => {
    held();
    await run();
    expect(attemptCiRepair).not.toHaveBeenCalled();
    world.head = 'sha-new';
    world.behind = 0;

    await run();

    expect(attemptCiRepair).toHaveBeenCalledTimes(1);
  });

  test('保留していない検査の失敗は修正する', async () => {
    held();

    await run([CHECK, 'Test Backend']);

    expect(updatePrBranch).not.toHaveBeenCalled();
    expect(attemptCiRepair).toHaveBeenCalledTimes(1);
  });

  test('head が本線を含んでいれば PR 自身の失敗として修正する', async () => {
    held();
    world.behind = 0;

    await run();

    expect(updatePrBranch).not.toHaveBeenCalled();
    expect(attemptCiRepair).toHaveBeenCalledTimes(1);
  });
});

describe('空・読めない場合', () => {
  test('保留記録が無いか head が読めない場合', async () => {
    await run();
    expect(attemptCiRepair).toHaveBeenCalledTimes(1);

    world.rows = [];
    seed(HOLD, { headSha: 'sha-held' });
    await run();
    expect(attemptCiRepair).toHaveBeenCalledTimes(2);

    world.rows = [];
    held();
    world.head = null;
    await run();
    expect(attemptCiRepair).toHaveBeenCalledTimes(2);
    expect(updatePrBranch).not.toHaveBeenCalled();
  });

  test('保留記録か遅れの数が読めなければ待つ', async () => {
    held();
    world.rowsUnreadable = true;
    await run();
    world.rowsUnreadable = false;
    world.behind = null;
    await run();

    expect(updatePrBranch).not.toHaveBeenCalled();
    expect(attemptCiRepair).not.toHaveBeenCalled();
  });

  test('競合している場合は競合の処理に渡す', async () => {
    held();
    world.mergeState = 'DIRTY';
    conflict.mockImplementationOnce(async () => true);

    await run();

    expect(conflict).toHaveBeenCalledTimes(1);
    expect(updatePrBranch).not.toHaveBeenCalled();
    expect(attemptCiRepair).not.toHaveBeenCalled();
  });
});

describe('更新の上限と反映待ち', () => {
  test('更新の再試行は3回までで通知は一度', async () => {
    held();
    world.updateOk = false;

    for (let i = 0; i < 4; i++) await run();
    expect(updatePrBranch).toHaveBeenCalledTimes(4);
    expect(notify).not.toHaveBeenCalled();

    await run();
    await run();

    expect(updatePrBranch).toHaveBeenCalledTimes(4);
    expect(attemptCiRepair).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0].type).toBe('auto_merge_ci_inherited_refresh_failed');
    expect(rowsOf(HOLD).filter((m) => m.refreshExhausted === true)).toHaveLength(1);
  });

  test('head の反映待ちでは修正しない', async () => {
    held();
    seed(UPDATE, { headSha: 'sha-held', ok: true }, 9 * 60_000);

    await run();
    expect(updatePrBranch).not.toHaveBeenCalled();
    expect(attemptCiRepair).not.toHaveBeenCalled();

    world.rows = [];
    held();
    seed(UPDATE, { headSha: 'sha-held', ok: true }, 11 * 60_000);
    await run();
    expect(updatePrBranch).toHaveBeenCalledTimes(1);
  });
});

describe('保留の記録', () => {
  test('同じ head で増えた本線由来の検査名を追記し、通知は一度', async () => {
    world.baseFailing = new Set([CHECK]);
    await run();
    world.baseFailing = new Set([CHECK, 'Lint Code']);

    await run([CHECK, 'Lint Code']);
    await run([CHECK, 'Lint Code']);

    expect(rowsOf(HOLD).map((m) => m.inherited)).toEqual([[CHECK], [CHECK, 'Lint Code']]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  test('head が読めない周回では保留を記録しない', async () => {
    world.baseFailing = new Set([CHECK]);
    world.head = null;

    await run();

    expect(rowsOf(HOLD)).toEqual([]);
    expect(attemptCiRepair).not.toHaveBeenCalled();
  });
});
