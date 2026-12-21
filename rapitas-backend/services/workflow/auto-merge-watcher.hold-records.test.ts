/**
 * auto-merge-watcher.hold-records テスト
 *
 * CI が通った PR を見張りがマージしなかった周回で、止めた確認の名前と詳細が warn と
 * 遷移 `auto_merge_held` に残ること、同じ理由・head の2周目は増えないこと、
 * `ci timeout` に最後の停止理由が付くことを、tick() を通して固定する（task 1741）。
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  completeTaskRow,
  db,
  dispose,
  handleCiFailure,
  HEAD,
  holdWarns,
  mergePullRequest,
  PR,
  resetWorld,
  rowsOf,
  seedCandidate,
  warns,
  world,
} from './auto-merge-watcher.hold-records.test-support';

const { AutoMergeWatcher } = await import('./auto-merge-watcher');
const { resetCandidateMemo } = await import('./auto-merge/candidate-memo');
const tick = () => AutoMergeWatcher.getInstance().tick();

afterAll(dispose);
beforeEach(resetWorld);

type Ids = { taskId: number; themeId: number };
interface Case {
  name: string;
  arrange: (ids: Ids) => unknown;
  reason: string;
  detail: string;
}

const gate = (reason: string, detail: string) => () => {
  world.gate = { ok: false, reason, detail };
};
const disableAutoRun = (themeId: number) =>
  db.themeAutoRun.updateMany({ where: { themeId }, data: { enabled: false } });
const mergeReturns = (result: { retriable?: boolean; error: string }) => () => {
  world.merge = async () => ({ success: false, ...result });
};

const CASES: Case[] = [
  {
    name: '必須ワークフロー未完了',
    arrange: gate('workflows_pending', 'CI, CodeQL'),
    reason: 'workflows_pending',
    detail: 'CI, CodeQL',
  },
  {
    name: '行数の検査の失敗',
    arrange: gate('gate_error', 'git fetch failed'),
    reason: 'gate_error',
    detail: 'git fetch failed',
  },
  {
    name: 'リスクの保留',
    arrange: gate('risk_hold', 'score 80'),
    reason: 'risk_hold',
    detail: 'score 80',
  },
  {
    name: '下書き状態の取得失敗',
    arrange: () => {
      world.draft = null;
    },
    reason: 'draft',
    detail: 'draft=null ciVerified=true promoted=false',
  },
  {
    name: '下書き（CI 未検証・unknown と CLEAN）',
    arrange: () => {
      world.bucket = 'unknown';
      world.mergeState = 'CLEAN';
      world.draft = true;
    },
    reason: 'draft',
    detail: 'draft=true ciVerified=false promoted=false',
  },
  {
    name: '下書きの昇格直後',
    arrange: () => {
      world.draft = true;
    },
    reason: 'draft',
    detail: 'draft=true ciVerified=true promoted=true',
  },
  {
    name: 'ガードの拒否（CI 通過）',
    arrange: ({ themeId }) => disableAutoRun(themeId),
    reason: 'auto_run_off:disabled',
    detail: 'canContinueAutoMerge refused',
  },
  {
    name: '送信直前の保留: excluded',
    arrange: ({ taskId }) =>
      db.task.update({ where: { id: taskId }, data: { autoRunExcluded: true } }),
    reason: 'excluded',
    detail: 'merge held before sending',
  },
  {
    name: '送信直前の保留: awaiting_human_approval',
    arrange: () => {
      world.protectedFiles = ['.github/workflows/ci.yml'];
    },
    reason: 'awaiting_human_approval',
    detail: 'merge held before sending',
  },
  {
    name: '送信直前の保留: lookup_failed',
    arrange: () => {
      world.prUnreadable = true;
    },
    reason: 'lookup_failed',
    detail: 'merge held before sending',
  },
  {
    name: '検証担当の未確認',
    arrange: () => {
      world.verifierOk = false;
    },
    reason: 'verifier_unconfirmed',
    detail: 'verifierConfirmedForCompletion refused',
  },
  {
    name: '再試行扱い',
    arrange: mergeReturns({ retriable: true, error: 'Head branch was behind base' }),
    reason: 'merge_retry',
    detail: 'Head branch was behind base',
  },
];

async function expectOneHold(taskId: number, reason: string, detail: string) {
  const rows = await rowsOf(taskId);
  expect(rows.map((r) => r.meta)).toEqual([{ reason, detail, headSha: HEAD, prNumber: PR }]);
  expect(rows[0]).toMatchObject({
    fromStatus: 'verify_done',
    toStatus: 'verify_done',
    actor: 'system',
    phase: 'verify',
  });
  expect(holdWarns().map((w) => w.fields)).toEqual([
    { taskId, prNumber: PR, reason, detail, headSha: HEAD },
  ]);
}

describe('保留した周回の記録', () => {
  test.each(CASES)('$name: warn と行が1件、2周目は増えない', async (c) => {
    const ids = await seedCandidate();
    await c.arrange(ids);

    await tick();
    await expectOneHold(ids.taskId, c.reason, c.detail);
    await tick();
    await expectOneHold(ids.taskId, c.reason, c.detail);
    expect(completeTaskRow).not.toHaveBeenCalled();
  });

  test('送信前の取り消しは stopped として残り、同じ取消の2周目は増えない', async () => {
    const { taskId, themeId } = await seedCandidate();
    world.merge = async () => {
      await disableAutoRun(themeId);
      return { success: false, error: 'Merge canceled before publication' };
    };

    await tick();

    await expectOneHold(taskId, 'stopped', 'Merge canceled before publication');
    expect(await rowsOf(taskId, 'auto_merge_blocked')).toHaveLength(0);
    expect(mergePullRequest).toHaveBeenCalledTimes(1);

    // 入口ガードを再許可し、送信前の同じ取消まで再び到達させる。
    await db.themeAutoRun.updateMany({ where: { themeId }, data: { enabled: true } });
    await tick();

    expect(mergePullRequest).toHaveBeenCalledTimes(2);
    await expectOneHold(taskId, 'stopped', 'Merge canceled before publication');
    expect(await rowsOf(taskId, 'auto_merge_blocked')).toHaveLength(0);
    expect(completeTaskRow).not.toHaveBeenCalled();
  });

  test('pr モードでも事前ゲートの保留は残る', async () => {
    const { taskId } = await seedCandidate({ mode: 'pr' });
    world.gate = { ok: false, reason: 'workflows_pending', detail: 'CI' };

    await tick();

    await expectOneHold(taskId, 'workflows_pending', 'CI');
  });

  test('head が読めなくても unknown として1回だけ残る', async () => {
    const { taskId } = await seedCandidate();
    world.gate = { ok: false, reason: 'risk_hold', detail: '' };
    world.head = null;

    await tick();
    await tick();

    expect((await rowsOf(taskId)).map((r) => r.meta.headSha)).toEqual(['unknown']);
    expect(holdWarns()).toHaveLength(1);
  });

  test('head か理由が変われば1件ずつ増え、detail だけの変化と再来した理由は増えない', async () => {
    const { taskId } = await seedCandidate();
    const hold = async (reason: string, detail: string) => {
      world.gate = { ok: false, reason, detail };
      // NOTE: Since task 2162 a workflows_pending round leaves an 'error' memo that skips the
      // candidate for RECHECK_MS. This test pins hold-record dedup, not the memo, and does not
      // advance the clock, so each round starts from an empty memo.
      resetCandidateMemo();
      await tick();
      return (await rowsOf(taskId)).length;
    };

    expect(await hold('workflows_pending', 'CI')).toBe(1);
    expect(await hold('workflows_pending', 'CodeQL')).toBe(1);
    expect(await hold('risk_hold', 'x')).toBe(2);
    expect(await hold('workflows_pending', 'CI')).toBe(2);
    world.head = 'b'.repeat(40);
    expect(await hold('workflows_pending', 'CI')).toBe(3);
    expect(holdWarns()).toHaveLength(3);
  });
});

describe('記録しない周回', () => {
  const expectNoHold = async (taskId: number) => {
    expect(await rowsOf(taskId)).toHaveLength(0);
    expect(holdWarns()).toHaveLength(0);
  };

  test('すべて通ってマージした', async () => {
    const { taskId } = await seedCandidate();

    await tick();

    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(completeTaskRow).toHaveBeenCalledTimes(1);
    expect(await rowsOf(taskId, 'auto_merged')).toHaveLength(1);
    await expectNoHold(taskId);
  });

  test('ガードの拒否でも CI が未完了なら記録しない', async () => {
    const { taskId, themeId } = await seedCandidate();
    await disableAutoRun(themeId);
    world.bucket = 'pending';

    await tick();

    expect(mergePullRequest).not.toHaveBeenCalled();
    await expectNoHold(taskId);
  });

  test('ガードの拒否で CI が読めなければ記録しない', async () => {
    const { taskId, themeId } = await seedCandidate();
    await disableAutoRun(themeId);
    world.checksUnreadable = true;

    await tick();

    await expectNoHold(taskId);
  });

  test('ガードの拒否で blocking の検査が無い PR は、CLEAN のときだけ記録する', async () => {
    const { taskId, themeId } = await seedCandidate();
    await disableAutoRun(themeId);
    world.bucket = 'unknown';
    world.mergeState = 'BLOCKED';
    await tick();
    await expectNoHold(taskId);

    world.mergeState = 'CLEAN';
    await tick();

    expect((await rowsOf(taskId)).map((r) => r.meta.reason)).toEqual(['auto_run_off:disabled']);
  });

  test('重複の確認が読めない周回は記録せず、次の周回で記録する', async () => {
    const { taskId } = await seedCandidate();
    world.gate = { ok: false, reason: 'risk_hold', detail: 'x' };
    world.holdLookupFails = true;

    await tick();
    world.holdLookupFails = false;
    await expectNoHold(taskId);
    expect(warns.map((w) => w.msg)).toContain('[auto-merge] Could not record the hold');

    await tick();

    expect(await rowsOf(taskId)).toHaveLength(1);
    expect(mergePullRequest).not.toHaveBeenCalled();
  });

  test('ratchet_violation は CI 修復に任せる', async () => {
    const { taskId } = await seedCandidate();
    world.gate = { ok: false, reason: 'ratchet_violation', detail: 'a.ts: 501' };

    await tick();

    expect(handleCiFailure).toHaveBeenCalledTimes(1);
    await expectNoHold(taskId);
  });
});

describe('ci timeout の理由', () => {
  const expired = { waitSince: new Date(Date.now() - 91 * 60_000) };
  const blockedReasons = async (taskId: number) =>
    (await rowsOf(taskId, 'auto_merge_blocked')).map((r) => r.meta.reason);

  test('事前ゲートで止めていれば、その理由が付く', async () => {
    const { taskId } = await seedCandidate(expired);
    world.gate = { ok: false, reason: 'workflows_pending', detail: 'CodeQL' };

    await tick();

    expect(await blockedReasons(taskId)).toEqual(['ci timeout (held: workflows_pending: CodeQL)']);
  });

  test('下書きで止めていれば、その理由が付く', async () => {
    const { taskId } = await seedCandidate(expired);
    world.draft = null;

    await tick();

    expect(await blockedReasons(taskId)).toEqual([
      'ci timeout (held: draft: draft=null ciVerified=true promoted=false)',
    ]);
  });

  test('CI 自体が未完了なら、過去の保留理由は付けずにその旨を残す', async () => {
    const { taskId } = await seedCandidate(expired);
    world.gate = { ok: false, reason: 'risk_hold', detail: 'x' };
    await tick();
    world.bucket = 'pending';

    await tick();

    expect((await blockedReasons(taskId)).at(-1)).toBe(
      'ci timeout (CI checks not finished: state=pending)',
    );
    expect(await rowsOf(taskId)).toHaveLength(1);
  });
});
