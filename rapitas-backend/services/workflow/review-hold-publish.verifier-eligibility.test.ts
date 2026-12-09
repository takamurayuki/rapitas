/**
 * review-hold-publish.verifier-eligibility テスト
 *
 * 人間が保留を上書きした後の公開・完了（publishAfterReviewOverride）も、共通の
 * 完了チェックを通ることを固定する。陪審の争点の上書きは検証役の判定を省く
 * 理由にならない（保留の時点で検証役は判定されていないことがある）。
 * 不適格な検証役の上書きは、束縛（verify.md の sha256・worktree・git tree）が
 * 一致する間だけ有効。実物の共通チェック・verifier-eligibility を通す。
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { OverridePublisher } from './publish/override-publisher';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const recordTransition = mock(async (_t: Record<string, unknown>) => undefined);
mock.module('./transition-recorder', () => ({ recordTransition }));
mock.module('./blocked-task-write', () => ({
  writeBlockedTask: async () => undefined,
  writeBlockedTaskWithReason: async () => ({ task: {}, transitionWritten: true }),
  writeBlockedTaskWithReasonInTx: async () => ({ task: {}, transitionWritten: true }),
}));
mock.module('./workflow-cli-executor-helpers', () => ({ taskHasLinkedPr: async () => true }));
mock.module('./required-merge-hold', () => ({ holdForRequiredMerge: async () => true }));
mock.module('./verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: async () => false,
  isAwaitingStagedPrCompletion: async () => false,
}));
const { isNoChangeCompletion } =
  await import('../../routes/workflow/workflow-auto-commit-classify');
const performAutoCommitAndPR = mock(async (..._a: unknown[]) => {
  published = true;
  return {
    requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
    autoCommitResult: { success: true, filesChanged: 1 },
    autoPRResult: { success: true },
  };
});
// Injected by the route in production (services must not import routes).
const PUBLISHER = {
  performAutoCommitAndPR,
  isNoChangeCompletion,
  handleVerifyGateBlocked: async () => ({}),
} as unknown as OverridePublisher;
mock.module('./verify-jury-completion', () => ({ readVerifySha256: async () => 'sha-5' }));
mock.module('../agents/verification/review-diff-fingerprint', () => ({
  currentDiffFingerprint: async () => 'fp-5',
}));
mock.module('./publish/workflow-auto-commit-binding', () => ({
  resolvePublishWorktree: async () => '/wt/5',
  publishBindingDrift: async () => drifts.shift() ?? null,
  checkBindingBeforeCommit: async () => ({ drift: null, stable: 'tree-5' }),
  bindingDriftAfterCommit: async () => null,
}));
let treeAfterPublish = 'tree-5';
/** Results of successive binding checks (empty = no drift). */
let drifts: Array<string | null | Promise<string | null>> = [];
let published = false;
mock.module('./publish/workflow-auto-commit-tree-identity', () => ({
  stagedTreeIdentity: async () => (published ? treeAfterPublish : 'tree-5'),
  committedTreeIdentity: async () => 'tree-5',
}));
const holdForHumanReview = mock(
  async (_p: Record<string, unknown>): Promise<'held' | 'cas_lost'> => 'held',
);
mock.module('./review-hold', () => ({
  REVIEW_HOLD_CAUSE: 'adversarial_review_awaiting_human',
  REVIEW_HOLD_RESOLVED_CAUSE: 'adversarial_review_hold_resolved',
  readReviewHold: async () => null,
  probeReviewHold: async () => ({ state: 'clear' }),
  holdForHumanReview,
}));

let verifierModel: string | null = null;
let resolvedMeta: Record<string, unknown> = {};
let runStatus = 'completed';
let noRun = false;
const verifierRun = async () =>
  noRun
    ? null
    : { modelName: verifierModel, status: runStatus, session: { mode: 'workflow-verifier' } };
const verifierLookup = mock(verifierRun);
let taskState = { workflowStatus: 'verify_done', haltReason: null as string | null, status: 'x' };
const updateMany = mock(async (_a: unknown) => ({ count: 1 }));
mock.module('../../config/database', () => ({
  prisma: {
    task: {
      updateMany,
      // Criteria the override binds to (design 4.5); unchanged throughout.
      findUnique: async () => ({
        ...taskState,
        goals: null,
        constraints: null,
        acceptanceCriteria: '["a"]',
      }),
    },
    agentExecution: {
      findFirst: verifierLookup,
      findMany: async () => [{ modelName: 'claude-sonnet-5-5' }],
    },
    workflowTransition: {
      findFirst: async () => ({
        cause: 'adversarial_review_hold_resolved',
        metadata: resolvedMeta,
      }),
    },
  },
}));

const { publishAfterReviewOverride } = await import('./review-hold-publish');
const { verifierConfirmedForCompletion } = await import('./verifier-completion-check');

const BINDING = { verifySha256: 'sha-5', diffFingerprint: 'fp-5', worktreePath: '/wt/5' };
/** Virtual clock of the wait; `onTick` plays what happens while it sleeps. */
let clock = 0;
let ticks = 0;
let onTick: (tick: number) => unknown = () => {};
const TIMING = {
  maxMs: 100,
  pollMs: 10,
  now: () => clock,
  sleep: async (ms: number) => {
    clock += ms;
    ticks += 1;
    if (ticks > 50) throw new Error('the wait did not stop');
    await onTick(ticks);
  },
};
const publish = (reason: 'unresolved_dispute' | 'ineligible_verifier') =>
  publishAfterReviewOverride(
    5,
    '# verify',
    {
      binding: BINDING,
      hold: { reason, detail: '', findings: [] },
    },
    PUBLISHER,
    TIMING,
  );
const causes = () => recordTransition.mock.calls.map((c) => c[0].cause);
const waitEnd = () =>
  recordTransition.mock.calls.find((c) => c[0].cause === 'review_override_verifier_wait_ended')?.[0]
    .metadata;
const finishRun = (model: string | null) => {
  runStatus = 'completed';
  verifierModel = model;
};

beforeEach(() => {
  verifierModel = null;
  resolvedMeta = { action: 'override', holdReason: 'unresolved_dispute' };
  treeAfterPublish = 'tree-5';
  published = false;
  drifts = [];
  runStatus = 'completed';
  noRun = false;
  taskState = { workflowStatus: 'verify_done', haltReason: null, status: 'x' };
  clock = 0;
  ticks = 0;
  onTick = () => {};
  recordTransition.mockClear();
  verifierLookup.mockReset().mockImplementation(verifierRun);
  updateMany.mockClear();
  performAutoCommitAndPR.mockClear();
  holdForHumanReview.mockClear();
});

test('陪審の争点の上書き＋検証役の実モデル未報告 → 公開も完了もせず、検証役で保留する', async () => {
  expect(await publish('unresolved_dispute')).toBe('verifier_unconfirmed');
  expect(verifierLookup).toHaveBeenCalledTimes(2);
  expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
  expect(holdForHumanReview.mock.calls[0]?.[0]).toMatchObject({
    reason: 'ineligible_verifier',
    source: 'override_publish',
  });
});

test('陪審の争点の上書き＋検証役が適格 → 従来どおり公開して完了する', async () => {
  verifierModel = 'claude-opus-5-5';
  expect(await publish('unresolved_dispute')).toBe('completed');
  expect(performAutoCommitAndPR).toHaveBeenCalledTimes(1);
  expect(updateMany).toHaveBeenCalledTimes(1);
});

test('不適格な検証役の上書きで束縛が一致 → 再判定せず公開して完了する', async () => {
  resolvedMeta = {
    action: 'override',
    holdReason: 'ineligible_verifier',
    binding: { verifySha256: 'sha-5', treeId: 'tree-5', worktreePath: '/wt/5' },
  };
  expect(await publish('ineligible_verifier')).toBe('completed');
  expect(verifierLookup).not.toHaveBeenCalled();
  expect(updateMany).toHaveBeenCalledTimes(1);
});

test('不適格な検証役の上書きでも、束縛の tree が違えば公開も完了もしない', async () => {
  resolvedMeta = {
    action: 'override',
    holdReason: 'ineligible_verifier',
    binding: { verifySha256: 'sha-5', treeId: 'tree-OLD', worktreePath: '/wt/5' },
  };
  expect(await publish('ineligible_verifier')).toBe('verifier_unconfirmed');
  expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  expect(updateMany).not.toHaveBeenCalled();
});

test('公開の途中で差分が変われば、公開後の完了の直前で止める', async () => {
  resolvedMeta = {
    action: 'override',
    holdReason: 'ineligible_verifier',
    binding: { verifySha256: 'sha-5', treeId: 'tree-5', worktreePath: '/wt/5' },
  };
  treeAfterPublish = 'tree-CHANGED';
  expect(await publish('ineligible_verifier')).toBe('verifier_unconfirmed');
  expect(performAutoCommitAndPR).toHaveBeenCalledTimes(1);
  expect(updateMany).not.toHaveBeenCalled();
});

test('実行中でモデル未報告なら終了を待ち、適格なら公開する', async () => {
  runStatus = 'running';
  onTick = (tick) => {
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
    expect(holdForHumanReview).not.toHaveBeenCalled();
    if (tick === 3) finishRun('claude-opus-5-5');
  };
  expect(await publish('unresolved_dispute')).toBe('completed');
  expect(ticks).toBe(3);
  expect(performAutoCommitAndPR).toHaveBeenCalledTimes(1);
  expect(holdForHumanReview).not.toHaveBeenCalled();
  expect(causes()).toContain('review_override_verifier_wait_started');
  expect(waitEnd()).toMatchObject({ outcome: 'ended', waitedMs: 30 });
});

test.each(['pending', 'waiting_for_input'])('%s で空白のモデル名も待つ', async (status) => {
  runStatus = status;
  verifierModel = '  ';
  onTick = () => finishRun('claude-opus-5-5');
  expect(await publish('unresolved_dispute')).toBe('completed');
  expect(ticks).toBe(1);
});

test('終了してもモデルが空なら検証役で保留する', async () => {
  runStatus = 'running';
  onTick = () => finishRun(null);
  expect(await publish('unresolved_dispute')).toBe('verifier_unconfirmed');
  expect(ticks).toBe(1);
  expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  expect(holdForHumanReview.mock.calls[0]?.[0]).toMatchObject({
    reason: 'ineligible_verifier',
    source: 'override_publish',
  });
});

test('検証役の実行が無ければ待たない', async () => {
  noRun = true;
  expect(await publish('unresolved_dispute')).toBe('completed');
  expect(ticks).toBe(0);
  expect(causes()).not.toContain('review_override_verifier_wait_started');
});

test('モデル報告済みなら実行中でも待たない', async () => {
  runStatus = 'running';
  verifierModel = 'claude-opus-5-5';
  expect(await publish('unresolved_dispute')).toBe('completed');
  expect(ticks).toBe(0);
});

test('上限に達したら従来の判定で保留する', async () => {
  runStatus = 'running';
  expect(await publish('unresolved_dispute')).toBe('verifier_unconfirmed');
  expect(clock).toBe(100);
  expect(waitEnd()).toMatchObject({ outcome: 'timed_out', waitedMs: 100 });
  expect(holdForHumanReview).toHaveBeenCalledTimes(1);
});

test('上限ちょうどの時点で終了していれば ended として判定する', async () => {
  runStatus = 'running';
  onTick = (tick) => tick === 10 && finishRun('claude-opus-5-5');
  expect(await publish('unresolved_dispute')).toBe('completed');
  expect(waitEnd()).toMatchObject({ outcome: 'ended', waitedMs: 100 });
});

test('読み取りが続けて失敗したら待ちを打ち切る', async () => {
  runStatus = 'running';
  onTick = (tick) => {
    if (tick === 1) {
      for (let i = 0; i < 3; i += 1) {
        verifierLookup.mockImplementationOnce(async () => {
          throw new Error('db down');
        });
      }
    }
  };
  expect(await publish('unresolved_dispute')).toBe('verifier_unconfirmed');
  expect(ticks).toBe(3);
  expect(waitEnd()).toMatchObject({ outcome: 'unreadable' });
});

test('読み取りの失敗が1回だけなら待ち続ける', async () => {
  runStatus = 'running';
  onTick = (tick) => {
    if (tick === 1) {
      verifierLookup.mockImplementationOnce(async () => {
        throw new Error('db down');
      });
    }
    if (tick === 2) finishRun('claude-opus-5-5');
  };
  expect(await publish('unresolved_dispute')).toBe('completed');
});

test.each([
  ['workflowStatus', { workflowStatus: 'research_done' }],
  ['haltReason', { haltReason: 'awaiting_review_decision' }],
  ['status', { status: 'cancelled' }],
])('待ち中にタスクが動いたら公開しない（%s）', async (_label, moved) => {
  runStatus = 'running';
  onTick = () => {
    taskState = { ...taskState, ...moved };
  };
  expect(await publish('unresolved_dispute')).toBe('already_moved');
  expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  expect(holdForHumanReview).not.toHaveBeenCalled();
});

test('待った後に束縛がずれていれば公開せず保留し直す', async () => {
  runStatus = 'running';
  drifts = [null, '差分が変わりました'];
  onTick = () => finishRun('claude-opus-5-5');
  expect(await publish('unresolved_dispute')).toBe('binding_mismatch');
  expect(performAutoCommitAndPR).not.toHaveBeenCalled();
});

test('待ち中は他の完了経路が保留を書かずに拒否する', async () => {
  runStatus = 'running';
  const answers: boolean[] = [];
  onTick = async () => {
    answers.push(await verifierConfirmedForCompletion(5, 'merge_watcher'));
    expect(holdForHumanReview).not.toHaveBeenCalled();
    finishRun('claude-opus-5-5');
  };
  expect(await publish('unresolved_dispute')).toBe('completed');
  expect(answers).toEqual([false]);
  expect(await verifierConfirmedForCompletion(5, 'merge_watcher')).toBe(true);
});

test('待ちが実行中とみなす状態は、資格の判定の集合と一致する', async () => {
  const wait = await import('./publish/override/verifier-run-end-wait');
  const { judgeVerifierEligibility } = await import('./verifier-eligibility');
  for (const status of ['pending', 'running', 'waiting_for_input', 'completed', 'failed']) {
    runStatus = status;
    const live = (await judgeVerifierEligibility(5, 'in_run')).status === 'unreported';
    expect(wait.LIVE_VERIFIER_RUN_STATUSES.has(status)).toBe(live);
  }
});

// The other path asks after the override claimed the task but before its wait began.
test('完了確認の照会中に override が待ち始めても保留を書かない', async () => {
  runStatus = 'running';
  let startOverride: (drift: string | null) => void = () => {};
  drifts = [new Promise<string | null>((r) => (startOverride = r))];
  const publishing = publish('unresolved_dispute');
  let answerRead: () => void = () => {};
  const lateRead = new Promise<void>((r) => (answerRead = r));
  verifierLookup.mockImplementationOnce(async () => {
    await lateRead;
    return verifierRun();
  });
  const watcher = verifierConfirmedForCompletion(5, 'merge_watcher');
  await new Promise((r) => setTimeout(r, 20));
  // A watcher refused before its read must not leave the held response to the override.
  verifierLookup.mockReset().mockImplementation(verifierRun);
  onTick = async () => {
    answerRead();
    expect(await watcher).toBe(false);
    expect(holdForHumanReview).not.toHaveBeenCalled();
    finishRun('claude-opus-5-5');
  };
  startOverride(null);
  expect(await publishing).toBe('completed');
  expect(holdForHumanReview).not.toHaveBeenCalled();
});
