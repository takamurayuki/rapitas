/**
 * workflow-auto-commit.card-stage.test
 *
 * From the production entry performAutoCommitAndPR to the task list: while each
 * post-verify step runs, the list annotator reports the stage the card shows.
 * The gate, git queries and GitHub are doubles that read the list mid-step.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

type Row = { eventType: string; correlationId?: string; payload: Record<string, unknown> };
const rows: Row[] = [];
/** Runs right after a record is written, before the next queued one. */
let afterAppend: ((row: Row) => Promise<void>) | null = null;
/** What each double saw in the task list while it ran. */
let seen: Array<[string, unknown]> = [];
let capture: (label: string) => Promise<void> = async () => {};
mock.module('../../services/memory/timeline', () => ({
  appendEvent: async (e: Row) => {
    rows.push(e);
    await afterAppend?.(e);
    return { id: rows.length };
  },
  queryEvents: async () => [],
}));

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
let gateCalls = 0;
mock.module('../../services/agents/verification/verification-gate', () => ({
  runVerificationGate: async () => {
    gateCalls += 1;
    await capture(`gate${gateCalls}`);
    return gateQueue.shift() ?? { ok: true, result: null, verdict: 'pass' };
  },
}));

mock.module('../../services/agents/agent-orchestrator', () => ({
  AgentOrchestrator: {
    getInstance: () => ({
      createPullRequest: async () => {
        await capture('pr');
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
    if (args[0] === 'fetch') await capture('fetch');
    if (args[0] === 'merge') return 'Merge made by the ort strategy.';
    if (args[0] === 'diff') return 'a.ts';
    return '1';
  },
}));
mock.module('../../services/workflow/harness-drift-sync', () => ({
  syncHarnessIfDrifted: async () => {
    await capture('harness');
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
    await capture('presave');
    return { ok: preSaveOk, summary: 'secret=NG', record: {} };
  },
  saveTaskWorkLocally: async () => {
    return { success: true, hash: 'abc', branch: 'feature/t1654', filesChanged: 2 };
  },
}));

const { performAutoCommitAndPR } = await import('./workflow-auto-commit');
const { attachAutoRunCardStatus } = await import('../../services/task/auto-run-card-status');
const { hasUnabandonedPublication, resetPublicationActivity } =
  await import('../../services/workflow/publish/publication-activity');
const { flushVerifyStageWrites, resetVerifyStageState } =
  await import('../../services/workflow/verify-stage/stage-recorder');

let autoRuns: Array<{ themeId: number; currentTaskId: number }> = [];
const listDb = {
  timelineEvent: {
    findMany: async ({ where }: { where: { correlationId: string } }) =>
      rows
        .filter((r) => r.correlationId === where.correlationId)
        .map((r) => ({ eventType: r.eventType, payload: JSON.stringify(r.payload) })),
  },
  themeAutoRun: { findMany: async () => autoRuns },
  workflowQueueItem: { findMany: async () => [] },
  agentExecution: { findMany: async () => [] },
  workflowTransition: { findFirst: async () => null },
  task: { findMany: async () => [] },
  userSettings: { findFirst: async () => null },
} as unknown as Parameters<typeof attachAutoRunCardStatus>[0];

const CONDITIONS = [
  ['テーマ無しの手動実行', null, []],
  ['自動実行が停止中のテーマ', 1, []],
  ['自動実行が別のタスクを選んでいる', 1, [{ themeId: 1, currentTaskId: 999 }]],
] as const;

let themeId: number | null = null;

async function stageOnList(): Promise<unknown> {
  const [task] = await attachAutoRunCardStatus(listDb, [
    {
      id: 1654,
      themeId,
      parentId: null,
      status: 'in-progress',
      theme: themeId === null ? null : { isDevelopment: true, workingDirectory: 'C:\\work' },
    },
  ]);
  return (task as { publicationStage?: unknown }).publicationStage;
}

beforeEach(() => {
  rows.length = 0;
  seen = [];
  afterAppend = null;
  abortAtStep = null;
  gateQueue = [];
  gateCalls = 0;
  openPr = null;
  preSaveOk = true;
  headQueue = [HEAD_A, HEAD_B];
  resetVerifyStageState();
  resetPublicationActivity();
  capture = async (label) => {
    await flushVerifyStageWrites();
    seen.push([label, await stageOnList()]);
  };
});

describe('performAutoCommitAndPR → task list', () => {
  test.each(CONDITIONS)('後処理の各段が一覧に届く: %s', async (_name, theme, running) => {
    themeId = theme;
    autoRuns = [...running];

    const result = await performAutoCommitAndPR(1654, '# verify');
    await flushVerifyStageWrites();

    expect(result.autoPRResult?.success).toBe(true);
    expect(seen).toEqual([
      ['presave', 'check'],
      ['harness', 'sync'],
      ['gate1', 'check'],
      ['fetch', 'sync'],
      ['gate2', 'recheck'],
      ['gate3', 'recheck'],
      ['pr', 'publish'],
    ]);
    expect(await stageOnList()).toBeNull();
  });

  test.each(CONDITIONS)(
    '境界5 再検査の失敗では段階を出さない: %s',
    async (_name, theme, running) => {
      themeId = theme;
      autoRuns = [...running];
      gateQueue = [
        { ok: true, result: null, verdict: 'pass' },
        { ok: false, result: null, verdict: 'fail' },
      ];
      let afterFailure: { tracked: boolean; stage: unknown } | null = null;
      afterAppend = async (row) => {
        if (row.eventType !== 'verify_stage_finished' || row.payload.stage !== 'base_sync_gate')
          return;
        const tracked = hasUnabandonedPublication(1654);
        afterFailure = { tracked, stage: await stageOnList() };
      };

      await performAutoCommitAndPR(1654, '# verify');
      await flushVerifyStageWrites();

      expect(afterFailure).toEqual({ tracked: true, stage: null });
      expect(await stageOnList()).toBeNull();
    },
  );
});
