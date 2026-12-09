/**
 * report-flow.chain.test
 *
 * One declared report task, one in-memory state, carried from the research save
 * to completion through the production entry points (task 1866): save pipeline,
 * implementer post-processing, self-verification job, claim check, completion
 * gate and publication gate. git and the checks are real; the DB, the LLM
 * reviews and GitHub are replaced.
 */
import { afterAll, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  createPrismaMock,
  databaseModuleFactory,
  prismaModelMock,
} from '../../../tests/helpers/mock-database';
import { claimBlock, criterion, report } from '../../../tests/helpers/verify-claim-fixtures';
import { useUntrackedSpawn } from '../claim-repo.test-support';
import {
  makeCatalogRepo,
  type CatalogRepo,
} from '../../agents/verification/check-catalog/catalog-repo.fixture';
import type { AgentExecutionResult } from '../../agents/base-agent';

const TASK = 1;
const SESSION = 7;
let repo: CatalogRepo;
const row = {
  id: TASK,
  title: 'Analyse the bounce reasons',
  description: null as string | null,
  acceptanceCriteria: JSON.stringify(['分析の表がある']),
  deliverable: 'report',
  parentId: null,
  githubPrId: null,
  status: 'in-progress',
  workflowStatus: 'draft' as string,
  workflowMode: 'standard',
  haltReason: null,
  updatedAt: new Date('2026-12-08T00:00:00Z'),
  theme: null,
};
const ledger: { cause: string; toStatus: string }[] = [];
const events: Record<string, unknown>[] = [];
const files = new Map<string, string>();

const session = () => ({ id: SESSION, branchName: 'work', worktreePath: repo.dir });
const updateTask = async ({ data }: { data: Partial<typeof row> }) => {
  Object.assign(row, data);
  return { ...row };
};
type Where = Record<string, unknown>;
const matches = (item: Record<string, unknown>, where: Where = {}) =>
  Object.entries(where).every(([k, v]) => typeof v === 'object' || item[k] === v);

mock.module('../../../config/logger', () => ({
  logger: { info() {}, warn() {}, error() {}, debug() {}, child: () => ({}) },
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  getBackendLogFilePath: () => 'backend-test.log',
}));
mock.module('../../../config/database', () =>
  databaseModuleFactory(
    createPrismaMock({
      task: prismaModelMock({
        findUnique: mock(async () => ({
          ...row,
          developerModeConfig: { agentSessions: [session()] },
        })),
        count: mock(async () => 0),
        update: mock(updateTask),
        updateMany: mock(async (args: { where: Where; data: Partial<typeof row> }) => {
          const { workflowStatus } = args.where;
          if (workflowStatus !== undefined && workflowStatus !== row.workflowStatus)
            return { count: 0 };
          await updateTask(args);
          return { count: 1 };
        }),
      }),
      agentSession: prismaModelMock({
        findFirst: mock(async () => session()),
        // The session window attributes a late file to this task's own run.
        findMany: mock(async () => [{ ...session(), createdAt: new Date(0), startedAt: null }]),
      }),
      agentExecutionConfig: prismaModelMock({
        findUnique: mock(async () => ({
          autoCommit: true,
          autoCreatePR: true,
          autoMergePR: false,
          workingDirectory: repo.dir,
          targetBranch: 'develop',
        })),
      }),
      timelineEvent: prismaModelMock({
        create: mock(async ({ data }: { data: Record<string, unknown> }) => {
          events.push({ ...data, id: events.length + 1, createdAt: new Date() });
          return { id: events.length };
        }),
        findMany: mock(async (args?: { where?: Where }) =>
          events.filter((e) => matches(e, args?.where)).reverse(),
        ),
        count: mock(
          async (args?: { where?: Where }) => events.filter((e) => matches(e, args?.where)).length,
        ),
      }),
      workflowTransition: prismaModelMock(),
      workflowFile: prismaModelMock({
        findMany: mock(async () => [...files.keys()].map((fileType) => ({ fileType }))),
      }),
      workflowFileVersion: prismaModelMock(),
      workflowModeConfig: prismaModelMock(),
      userSettings: prismaModelMock(),
      theme: prismaModelMock(),
      workflowQueueItem: prismaModelMock(),
      gitHubPullRequest: prismaModelMock(),
    }),
  ),
);

const realFiles = { ...(await import('../workflow-file-utils')) };
mock.module('../workflow-file-utils', () => ({
  ...realFiles,
  readWorkflowFile: async (_id: number, type: string) => files.get(type) ?? null,
  writeWorkflowFile: async (_id: number, type: string, content: string) => {
    files.set(type, content);
    return content;
  },
  cleanupRootWorkflowFiles: async () => {},
}));
mock.module('../transition-recorder', () => ({
  recordTransition: async (t: { cause: string; toStatus: string }) => {
    ledger.push(t);
  },
}));
const runtimeStage = mock(async () => null);
mock.module('../../agents/verification/runtime-verification-stage', () => ({
  runRuntimeVerificationStage: runtimeStage,
}));
const realResolver = { ...(await import('../../task/task-resolver')) };
mock.module('../../task/task-resolver', () => ({
  ...realResolver,
  resolvePreferredBaseBranch: async () => 'develop',
}));

// The LLM reviews and the stateful receipt writes of the save.
const receipt = () => ({ taskId: TASK, executionId: null, evaluatedUpdatedAt: row.updatedAt });
mock.module('../requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: receipt(),
  }),
}));
const completeTask = mock(async (..._args: unknown[]) => {
  Object.assign(row, { status: 'done', workflowStatus: 'completed' });
  return { committed: true, reason: 'ok' };
});
mock.module('../requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => {},
  advanceReviewedVerify: async (_db: unknown, r: unknown) => {
    row.workflowStatus = 'verify_done';
    return r;
  },
  completeReviewedTask: completeTask,
}));
mock.module('../../../routes/workflow/handlers/file-save/critic-gate', () => ({
  runPhaseCriticGate: async ({ newStatus }: { newStatus?: string }) => ({ newStatus }),
}));
/** Runs between the completion gate and the publication: where a late write lands. */
let duringDiffReview = () => {};
mock.module('../../../routes/workflow/handlers/file-save/verify-adversarial-review', () => ({
  runAdversarialDiffReview: async ({
    newStatus,
    verifyGateBlocked,
  }: {
    newStatus: string;
    verifyGateBlocked: boolean;
  }) => {
    duringDiffReview();
    return { newStatus, verifyGateBlocked, staleVerifyRequest: false };
  },
}));
mock.module('../verifier-eligibility', () => ({
  holdIfVerifierIneligible: async () => ({ outcome: 'ok', judgement: { status: 'eligible' } }),
}));

// GitHub and the git writes of the publication.
const createPullRequest = mock(async () => ({ success: false, error: 'not expected' }));
mock.module('../../agents/agent-orchestrator', () => ({
  AgentOrchestrator: {
    getInstance: () => ({
      createBranch: async () => {},
      createCommit: async () => {
        const dirty = repo.git('status', '--porcelain', '--untracked-files=all').trim();
        if (dirty) repo.commit('save');
        return {
          hash: repo.git('rev-parse', 'HEAD').trim(),
          branch: 'work',
          filesChanged: dirty ? dirty.split('\n').length : 0,
          additions: 0,
          deletions: 0,
          alreadyCommitted: !dirty,
        };
      },
      createPullRequest,
    }),
  },
}));
mock.module('../harness-drift-sync', () => ({ syncHarnessIfDrifted: async () => null }));
mock.module('../publication-cancellation-guard', () => ({
  PUBLICATION_CANCELLED_ERROR: 'cancelled',
  publicationAborted: async () => false,
}));
const prStage = mock(async (p: { result: Record<string, unknown> }) => {
  p.result.autoPRResult = { success: false, error: 'No commits between develop and work' };
  return null;
});
mock.module('../publish/auto-commit-pr-stage', () => ({ runPrCreationStage: prStage }));
mock.module('../../../routes/workflow/workflow-auto-commit-publish-guard', () => ({
  syncAndReverifyBeforePublish: async (p: { verdict: string; verifiedRevision: string }) => ({
    ok: true,
    verdict: p.verdict,
    verifiedRevision: p.verifiedRevision,
    headRevision: p.verifiedRevision,
  }),
}));
mock.module('../../../routes/workflow/workflow-activity-logger', () => ({
  logAutoCommit: async () => {},
  logAutoPR: async () => {},
}));
mock.module('../../../routes/workflow/handlers/file-save/verify-commit-pr-side-effects', () => ({
  runVerifyCompletionSideEffects: () => {},
}));
const gateBlocked = mock(async (..._args: unknown[]) => ({ newStatus: 'plan_approved' }));
mock.module('../../../routes/workflow/handlers/file-save/verify-commit-pr-gate-blocked', () => ({
  handleVerifyGateBlocked: gateBlocked,
}));
await useUntrackedSpawn();

const { ClaudeCodeAgent } = await import('../../agents/claude-code/agent-core');
const { saveGuardedFile } =
  await import('../../../routes/workflow/handlers/file-save/save-pipeline');
const { runPostProcessing } = await import('../workflow-cli-executor-postprocess');
const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('../verification-job-runner');
const { getJobByRunId } = await import('../verification-job-store');

setDefaultTimeout(120_000);

const repos: CatalogRepo[] = [];
afterAll(() => repos.forEach((r) => r.cleanup()));

/** A task branch with no change of its own, and a fresh task at `draft`. */
function freshTask(): void {
  repo = makeCatalogRepo(
    { 'package.json': '{"name":"f","private":true}\n', 'src/a.js': 'module.exports = 1;\n' },
    { withScripts: false },
  );
  repos.push(repo);
  // Backdated: checkGitDiff counts any commit of the last 5 minutes as the run's work.
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--amend', '--no-edit', '-q'],
    { cwd: repo.dir, env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } },
  );
  repo.git('checkout', '-q', '-b', 'work');
  Object.assign(row, { status: 'in-progress', workflowStatus: 'draft' });
  ledger.length = 0;
  events.length = 0;
  files.clear();
  duringDiffReview = () => {};
  for (const m of [runtimeStage, completeTask, createPullRequest, prStage, gateBlocked])
    m.mockClear();
}

/** The agent process ends having written nothing: the real resolver decides. */
function endAgentRun(): Promise<AgentExecutionResult> {
  const agent = new ClaudeCodeAgent('a1', 'agent');
  type Build = (
    code: number,
    workDir: string,
    startTime: number,
    resolve: (r: AgentExecutionResult) => void,
    taskId: number,
  ) => () => void;
  const build = (agent as unknown as { buildResolveAfterParse: Build }).buildResolveAfterParse;
  return new Promise((resolve) => {
    build.call(agent, 0, repo.dir, Date.now(), resolve, TASK)();
  });
}

const save = (fileType: 'research' | 'plan' | 'verify', content: string) =>
  saveGuardedFile(
    TASK,
    fileType,
    { content },
    { status: 200 },
    { task: { ...row } } as never,
    { ok: true, status: row.workflowStatus } as never,
  );

/** Research → plan → implementer run → post-processing → self-verification job. */
async function walkToVerification() {
  expect(await endAgentRun()).toMatchObject({ success: true });
  await save('research', '# 調査\n\n## 結論\n\n差し戻しの理由は3種類。\n');
  expect(row.workflowStatus).toBe('research_done');
  files.set('plan', '# 計画\n\n## 変更予定ファイル\n\n- `verify.md`\n');
  row.workflowStatus = 'in_progress';

  const implementer = await endAgentRun();
  expect(implementer).toMatchObject({ success: true });
  const advance = mock(async () => ({ success: true }) as never);
  await runPostProcessing({
    taskId: TASK,
    transition: { role: 'implementer', nextStatus: 'verify_done', outputFile: null } as never,
    session: { id: SESSION },
    language: 'ja',
    effectiveSuccess: implementer.success,
    phaseStatus: 'in_progress',
    isInvestigationPhase: false,
    advanceWorkflow: advance,
    publishCiRepairFix: async () => true,
  });
  await Bun.sleep(1200); // the verifier is started on a 1s timer
  expect(advance).toHaveBeenCalledTimes(1);

  const begun = await beginVerificationRun(TASK, repo.dir);
  await runVerificationGateAndRecord(
    TASK,
    begun.runId,
    repo.dir,
    begun.cacheInputsBefore,
    begun.keyBefore,
  );
  const job = await getJobByRunId(TASK, begun.runId);
  expect(job).toMatchObject({ status: 'completed', ok: true, unverifiable: false });
  const verifyMd = report(
    claimBlock({
      runId: begun.runId,
      sha: repo.git('rev-parse', 'HEAD').trim(),
      tests: { ran: false, failed: 0, passed: null },
      criteria: [criterion(1, 'met', '分析の表を確認')],
    }),
    '| 分析 | 表を作成 | 変更なし |',
  );
  return { verifyMd };
}

/** Every record that holds or bounces a task. */
const holdsAndBounces = () =>
  ledger.filter((t) => !/^(file_saved:|verify_passed|verify_no_change)/.test(t.cause));

describe('report-flow chain: 同じタスクの状態を引き継ぐ', () => {
  test('調査から完了まで保留と差し戻しが0件', async () => {
    freshTask();
    const { verifyMd } = await walkToVerification();
    await save('verify', verifyMd);

    expect(row).toMatchObject({ status: 'done', workflowStatus: 'completed' });
    expect(completeTask.mock.calls[0]?.[2]).toEqual({ cause: 'verify_no_change_confirmed' });
    expect(holdsAndBounces()).toEqual([]);
    expect(gateBlocked).not.toHaveBeenCalled();
    expect(runtimeStage).not.toHaveBeenCalled();
    expect(createPullRequest).not.toHaveBeenCalled();
  });

  test('完了ゲート通過後の書き込みは後段の検証で止まり完了しない', async () => {
    freshTask();
    const { verifyMd } = await walkToVerification();
    let statusAtWrite = '';
    duringDiffReview = () => {
      statusAtWrite = row.workflowStatus;
      expect(holdsAndBounces()).toEqual([]); // the completion gate let it through
      repo.write('src/late.js', 'module.exports = 3;\n');
    };
    await save('verify', verifyMd);

    expect(statusAtWrite).toBe('in_progress');
    expect(completeTask).not.toHaveBeenCalled();
    expect(prStage).not.toHaveBeenCalled();
    expect(gateBlocked).toHaveBeenCalledTimes(1);
    // The publication gate's own verdict, not a pre-save or infrastructure stop.
    expect(gateBlocked.mock.calls[0]?.[0]).toMatchObject({
      gateReason: expect.stringContaining('no-change=NG'),
    });
    expect(row.workflowStatus).not.toBe('completed');
  });
});
