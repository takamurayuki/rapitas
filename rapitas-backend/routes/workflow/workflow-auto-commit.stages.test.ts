/**
 * workflow-auto-commit.stages.test
 *
 * The task 1654 flow from the production entry performAutoCommitAndPR: every
 * stage leaves a start and a finish with its duration. The pre-PR base sync, the
 * publish guard and the git push are the real ones; the gate, git queries and
 * GitHub are doubles that advance a manual clock. The last block starts one step
 * earlier, at the verify.md save, so the diff review and the publication are one run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

type Row = { eventType: string; payload: Record<string, unknown> };
const rows: Row[] = [];
let appendFails = false;
mock.module('../../services/memory/timeline', () => ({
  appendEvent: async (e: Row) => {
    if (appendFails) throw new Error('db is down');
    rows.push(e);
    return { id: rows.length };
  },
  queryEvents: async () => [],
}));

let now = 0;
const spend = (ms: number) => {
  now += ms;
};

mock.module('../../config', () => ({
  prisma: {
    agentExecutionConfig: {
      findUnique: async () => ({
        autoCommit: true,
        autoCreatePR: true,
        autoMergePR: false,
        workingDirectory: 'C:\\work\\project',
        targetBranch: null,
      }),
    },
    task: {
      findUnique: async () => ({
        id: 1654,
        title: 'テストタスク',
        theme: { workingDirectory: 'C:\\work\\project', defaultBranch: 'develop' },
        developerModeConfig: {
          agentSessions: [{ id: 1, branchName: 'feature/t1654', worktreePath: null }],
        },
      }),
    },
  },
  getProjectRoot: () => 'C:\\Projects\\other',
  createLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

let abortAtStep: string | null = null;
mock.module('../../services/workflow/publication-cancellation-guard', () => ({
  PUBLICATION_CANCELLED_ERROR: 'タスクが停止されたため、公開処理を中断しました。',
  publicationAborted: async (_taskId: number, step: string) => abortAtStep === step,
}));
mock.module('../../services/workflow/automation-policy', () => ({
  resolveAutomationPolicy: async () => ({
    autoCommit: true,
    autoCreatePR: true,
    autoMergePR: false,
  }),
  isStagedCompletionEnabled: () => true,
  resolveLandingMode: () => 'pr',
}));

type Gate = import('../../services/agents/verification/verification-gate').GateOutcome;
let gateQueue: Gate[] = [];
const gateDurations: number[] = [];
let gateCalls = 0;
mock.module('../../services/agents/verification/verification-gate', () => ({
  runVerificationGate: async () => {
    spend(gateDurations[gateCalls] ?? 0);
    gateCalls += 1;
    return gateQueue.shift() ?? { ok: true, result: null, verdict: 'pass' };
  },
}));

let repoDir = '';
let prFails = false;
mock.module('../../services/agents/agent-orchestrator', () => ({
  AgentOrchestrator: {
    getInstance: () => ({
      createPullRequest: async () => {
        spend(4_000);
        if (prFails) return { success: false, error: 'gh: authentication failed' };
        const { pushBranchForPr } =
          await import('../../services/agents/orchestrator/git-operations/pr/create/pr-branch-push');
        await pushBranchForPr(repoDir, 'feature/t1654');
        return { success: true, prUrl: 'https://example.com/pr/1', prNumber: 1 };
      },
    }),
  },
}));
mock.module('./workflow-activity-logger', () => ({
  logAutoCommit: async () => {},
  logAutoPR: async () => {},
}));
mock.module('../../services/github/pr-link', () => ({ linkAutoCreatedPr: async () => {} }));
mock.module('../../services/agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  FOREIGN_PR_ERROR_PREFIX: 'PR_IDENTITY_MISMATCH:',
}));
mock.module('../../services/workflow/auto-merge-notify', () => ({ notify: async () => {} }));
let openPr: { prNumber: number; url: string } | null = null;
mock.module('../../services/github/pr-duplicate-guard', () => ({
  findOpenPrForTask: async () => openPr,
  claimPrCreationLock: async () => true,
  releasePrCreationLock: async () => {},
}));
mock.module('./workflow-auto-commit-reuse-push', () => ({
  pushExistingPrBranch: async () => ({ success: false, error: 'rejected by remote' }),
}));
mock.module('../../services/agents/orchestrator/git-operations/pr/pr-draft-ops', () => ({
  readyPullRequest: async () => true,
}));
mock.module('../../services/github/git-exec', () => ({
  runGitCommand: async (args: string[]) => {
    if (args[0] === 'fetch') spend(3_000);
    if (args[0] === 'merge') return 'Merge made by the ort strategy.';
    if (args[0] === 'diff') return 'a.ts';
    return '1';
  },
}));
mock.module('../../services/workflow/harness-drift-sync', () => ({
  syncHarnessIfDrifted: async () => {
    spend(500);
    return null;
  },
}));
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
let headQueue: string[] = [];
let preSaveOk = true;
mock.module('./workflow-auto-commit-presave', () => ({
  listWorkingTreeChanges: async () => [],
  readHeadRevision: async () => (headQueue.length > 1 ? headQueue.shift()! : headQueue[0]),
  runPreSaveChecks: async () => {
    spend(2_000);
    return { ok: preSaveOk, summary: 'secret=NG', record: {} };
  },
  saveTaskWorkLocally: async () => {
    spend(1_000);
    return { success: true, hash: 'abc', branch: 'feature/t1654', filesChanged: 2 };
  },
}));

// The save entry: the review verdict and the completion writes are doubles.
const REVIEW_PASS = {
  newStatus: 'verify_done',
  verifyGateBlocked: false,
  staleVerifyRequest: false,
};
// NOTE: The result gate (#1919) reads workflowTransition, which this file's prisma double lacks.
mock.module('../../services/workflow/screen-mock/screen-mock-result-question', () => ({
  gateScreenMockResult: async () => 'pass',
}));
mock.module('./handlers/file-save/verify-completion-gate', () => ({
  runVerifyCompletionGate: async () => ({
    verifyGateBlocked: false,
    conflictTask: null,
    isConflictResolutionTask: false,
    preferredBaseBranchForVerify: 'develop',
  }),
}));
mock.module('./handlers/file-save/verify-adversarial-review', () => ({
  runAdversarialDiffReview: async () => {
    spend(60_000);
    return REVIEW_PASS;
  },
}));
mock.module('../../services/workflow/verifier-eligibility', () => ({
  holdIfVerifierIneligible: async () => ({ outcome: 'ok' }),
}));
mock.module('../../services/workflow/requirement-replan-commit', () => ({
  advanceReviewedVerify: async (_db: unknown, receipt: unknown) => receipt,
  assertReviewedTaskCurrent: async () => {},
  completeReviewedTask: async () => ({ committed: true }),
}));
mock.module('../../services/workflow/transition-recorder', () => ({
  recordTransition: async () => {},
}));
mock.module('../../services/workflow/completion-gate', () => ({
  shouldDeferCompletionForCi: () => true,
}));
mock.module('./handlers/file-save/verify-commit-pr-publish-outcome', () => ({
  resolvePrPublication: async () => ({ state: 'normal', prSatisfied: true }),
}));

const autoCommit = await import('./workflow-auto-commit');
const { runVerifyPostSaveAutomation } =
  await import('./handlers/file-save/verify-post-save-pipeline');
const { flushVerifyStageWrites, resetVerifyStageState, setVerifyStageClock } =
  await import('../../services/workflow/verify-stage/stage-recorder');
const performAutoCommitAndPR = (taskId: number, verify: string) =>
  autoCommit.performAutoCommitAndPR(taskId, verify).finally(() => flushVerifyStageWrites());

const finished = () =>
  rows.filter((r) => r.eventType === 'verify_stage_finished').map((r) => r.payload);
const startedStages = () =>
  rows.filter((r) => r.eventType === 'verify_stage_started').map((r) => r.payload.stage);
const endOf = (stage: string) => finished().find((p) => p.stage === stage);

function git(cwd: string, ...args: string[]) {
  const done = Bun.spawnSync(['git', ...args], { cwd });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
}

let root = '';
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'verify-stages-'));
  git(root, 'init', '--bare', 'remote.git');
  git(root, 'init', 'work');
  repoDir = join(root, 'work');
  for (const [key, value] of [
    ['user.name', 'test'],
    ['user.email', 'test@example.com'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', join(root, 'no-hooks')],
  ]) {
    git(repoDir, 'config', key, value);
  }
  git(repoDir, 'checkout', '-b', 'feature/t1654');
  git(repoDir, 'commit', '--allow-empty', '-m', 'init');
  git(repoDir, 'remote', 'add', 'origin', join(root, 'remote.git'));
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  rows.length = 0;
  appendFails = false;
  now = 0;
  abortAtStep = null;
  gateQueue = [];
  gateDurations.length = 0;
  gateCalls = 0;
  prFails = false;
  openPr = null;
  preSaveOk = true;
  headQueue = [HEAD_A, HEAD_B];
  resetVerifyStageState();
  setVerifyStageClock(() => now);
});

describe('performAutoCommitAndPR — stage records', () => {
  test('1654 flow records every stage with duration', async () => {
    gateQueue = [{ ok: true, result: null, verdict: 'pass', reusedFromRunId: 'self-check-1' }];
    gateDurations.push(120_000, 90_000, 80_000);

    const result = await performAutoCommitAndPR(1654, '# verify');

    expect(result.autoPRResult?.success).toBe(true);
    expect(startedStages()).toEqual([
      'pre_save_check',
      'local_commit',
      'harness_sync',
      'verification_gate',
      'base_sync',
      'base_sync_gate',
      'reverification_gate',
      'pr_creation',
      'push',
    ]);
    // row7: every started stage has a finish.
    expect(finished()).toHaveLength(startedStages().length);
    expect(
      Object.fromEntries(finished().map((p) => [p.stage, [p.result, p.durationMs, p.gate]])),
    ).toEqual({
      pre_save_check: ['passed', 2_000, undefined],
      local_commit: ['passed', 1_000, undefined],
      harness_sync: ['skipped', 500, undefined],
      verification_gate: ['passed', 120_000, 'reused'],
      base_sync: ['passed', 173_000, undefined],
      base_sync_gate: ['passed', 90_000, 'ran'],
      reverification_gate: ['passed', 80_000, 'ran'],
      push: ['passed', 0, undefined],
      pr_creation: ['passed', 4_000, undefined],
    });
  }, 60_000);

  test('a failed pre-save check ends there with its reason', async () => {
    preSaveOk = false;
    await performAutoCommitAndPR(1654, '# verify');
    expect(startedStages()).toEqual(['pre_save_check']);
    expect(endOf('pre_save_check')).toMatchObject({ result: 'failed', reason: 'secret=NG' });
  });

  test('a failed gate records the stage name and reason', async () => {
    gateQueue = [
      {
        ok: false,
        verdict: 'fail',
        result: { summary: 'typecheck=NG' } as NonNullable<Gate['result']>,
      },
    ];
    await performAutoCommitAndPR(1654, '# verify');
    expect(endOf('verification_gate')).toMatchObject({
      result: 'failed',
      reason: 'typecheck=NG',
      gate: 'ran',
    });
    expect(startedStages()).not.toContain('base_sync');
  });

  test('a failed re-check after the merge fails base_sync', async () => {
    gateQueue = [
      { ok: true, result: null, verdict: 'pass' },
      { ok: false, result: null, verdict: 'fail' },
    ];
    await performAutoCommitAndPR(1654, '# verify');
    expect(endOf('base_sync_gate')).toMatchObject({ result: 'failed' });
    expect(endOf('base_sync')).toMatchObject({ result: 'failed' });
    expect(startedStages()).not.toContain('pr_creation');
  });

  test('a failed PR creation and a failed push to an open PR are recorded', async () => {
    prFails = true;
    await performAutoCommitAndPR(1654, '# verify');
    expect(endOf('pr_creation')).toMatchObject({
      result: 'failed',
      reason: 'gh: authentication failed',
    });

    rows.length = 0;
    headQueue = [HEAD_A, HEAD_B];
    openPr = { prNumber: 9, url: 'https://example.com/pr/9' };
    await performAutoCommitAndPR(1654, '# verify');
    expect(endOf('push')).toMatchObject({ result: 'failed', reason: 'rejected by remote' });
    expect(endOf('pr_creation')).toMatchObject({ result: 'failed' });
  });

  test('abandoned publication records stopped', async () => {
    abortAtStep = 'after_verification_gate';
    await performAutoCommitAndPR(1654, '# verify');
    expect(endOf('base_sync')).toMatchObject({ result: 'stopped' });

    rows.length = 0;
    headQueue = [HEAD_A, HEAD_B];
    abortAtStep = 'entry';
    await performAutoCommitAndPR(1654, '# verify');
    expect(endOf('pre_save_check')).toMatchObject({ result: 'stopped' });

    rows.length = 0;
    headQueue = [HEAD_A, HEAD_B];
    abortAtStep = 'before_pr';
    await performAutoCommitAndPR(1654, '# verify');
    expect(endOf('pr_creation')).toMatchObject({ result: 'stopped' });
  });

  test('a failed publication never settles as passed', async () => {
    const settled = () =>
      rows.filter((r) => r.eventType === 'verify_stages_settled').map((r) => r.payload.outcome);
    prFails = true;
    await performAutoCommitAndPR(1654, '# verify');
    abortAtStep = 'entry';
    await performAutoCommitAndPR(1654, '# verify');
    expect(settled()).toEqual(['failed', 'stopped']);
  });

  test('append failure does not alter the pipeline', async () => {
    appendFails = true;
    prFails = true;
    const result = await performAutoCommitAndPR(1654, '# verify');
    expect(result.autoPRResult).toEqual({ success: false, error: 'gh: authentication failed' });
    expect(result.verifiedRevision).toBe(HEAD_B);
  });
});

describe('production entries below the pipeline', () => {
  test('base sync default verify records base_sync_gate', async () => {
    const { syncBaseIntoBranch } = await import('../../services/workflow/pre-pr-base-sync');
    const done = await syncBaseIntoBranch({
      gitCwd: 'C:\\work\\project',
      baseBranch: 'develop',
      taskId: 5,
    });
    await flushVerifyStageWrites();
    expect(done.status).toBe('clean');
    expect(endOf('base_sync_gate')).toMatchObject({ taskId: 5, result: 'passed', gate: 'ran' });
  });

  test('pushBranchForPr records push inside task context', async () => {
    const { pushBranchForPr } =
      await import('../../services/agents/orchestrator/git-operations/pr/create/pr-branch-push');
    const { withVerifyStageTask } =
      await import('../../services/workflow/verify-stage/stage-recorder');

    await withVerifyStageTask(6, () => pushBranchForPr(repoDir, 'feature/t1654'));
    await flushVerifyStageWrites();

    expect(rows.map((r) => [r.eventType, r.payload.stage, r.payload.taskId])).toEqual([
      ['verify_stage_started', 'push', 6],
      ['verify_stage_finished', 'push', 6],
    ]);
  }, 60_000);
});

describe('verify.md save to PR — the whole 1654 flow', () => {
  test('1654 flow records durations and one settle', async () => {
    gateQueue = [{ ok: true, result: null, verdict: 'pass', reusedFromRunId: 'self-check-1' }];
    gateDurations.push(120_000, 90_000, 80_000);

    const outcome = await runVerifyPostSaveAutomation({
      taskId: 1654,
      fileType: 'verify',
      newStatus: 'verify_done',
      savedContent: '# verify',
      completionReceipt: { taskId: 1654, executionId: 1 } as never,
    });
    await flushVerifyStageWrites();

    expect(outcome.reviewOutcome).toBe('passed');
    expect(outcome.autoCommitPRResult.autoPRResult?.success).toBe(true);
    expect(startedStages()).toEqual([
      'diff_review',
      'pre_save_check',
      'local_commit',
      'harness_sync',
      'verification_gate',
      'base_sync',
      'base_sync_gate',
      'reverification_gate',
      'pr_creation',
      'push',
    ]);
    expect(finished()).toHaveLength(startedStages().length);
    expect(Object.fromEntries(finished().map((p) => [p.stage, [p.result, p.durationMs]]))).toEqual({
      diff_review: ['passed', 60_000],
      pre_save_check: ['passed', 2_000],
      local_commit: ['passed', 1_000],
      harness_sync: ['skipped', 500],
      verification_gate: ['passed', 120_000],
      base_sync: ['passed', 173_000],
      base_sync_gate: ['passed', 90_000],
      reverification_gate: ['passed', 80_000],
      push: ['passed', 0],
      pr_creation: ['passed', 4_000],
    });
    // Every record of the run is its own, and the publication ends exactly once.
    const own = rows.filter((r) => r.eventType.startsWith('verify_stage'));
    expect(new Set(own.map((r) => r.payload.executionId))).toEqual(new Set([1]));
    const settles = rows.filter((r) => r.eventType === 'verify_stages_settled');
    expect(settles.map((r) => r.payload.outcome)).toEqual(['passed']);
    expect(own.at(-1)?.eventType).toBe('verify_stages_settled');
  }, 60_000);
});
