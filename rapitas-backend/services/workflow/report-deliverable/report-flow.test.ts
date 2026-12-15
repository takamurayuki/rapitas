/**
 * report-flow.test
 *
 * A report task walked through the production entry points in order (task 1866):
 * implementer run result, self-check handoff, automated verification, claim
 * check and completion gate — declared with no change, declared with a change,
 * and undeclared. git is real; only the DB and the app launch are replaced.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import {
  createPrismaMock,
  databaseModuleFactory,
  prismaModelMock,
} from '../../../tests/helpers/mock-database';
import {
  claimBlock,
  job,
  ACCEPTED_WITHOUT_SNAPSHOT,
} from '../../../tests/helpers/verify-claim-fixtures';
import { useUntrackedSpawn } from '../claim-repo.test-support';
import {
  makeCatalogRepo,
  type CatalogRepo,
} from '../../agents/verification/check-catalog/catalog-repo.fixture';
import type { AgentExecutionResult } from '../../agents/base-agent';

const DECLARED = 1;
const UNDECLARED = 2;
let worktreePath = '';
let workflowStatus = 'in_progress';

const holdAttempt = mock(async () => ({ count: 0 }));
// #1919: this test's prisma has no workflowTransition; the result-question gate has its own tests.
mock.module('../screen-mock/screen-mock-result-question', () => ({
  gateScreenMockResult: async () => 'pass',
}));
mock.module('../../../config/logger', () => ({
  logger: { info() {}, warn() {}, error() {}, debug() {}, child: () => ({}) },
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
  getBackendLogFilePath: () => 'backend-test.log',
}));
mock.module('../../../config/database', () =>
  databaseModuleFactory(
    createPrismaMock({
      task: prismaModelMock({
        findUnique: mock(async (args: { where: { id: number } }) => ({
          title: 'Analyse the bounce reasons',
          description: null,
          acceptanceCriteria: JSON.stringify(['分析の表がある']),
          deliverable: args.where.id === DECLARED ? 'report' : null,
          parentId: null,
          githubPrId: null,
          workflowStatus,
          theme: null,
        })),
        count: mock(async () => 0),
        updateMany: holdAttempt,
      }),
      agentSession: prismaModelMock({ findFirst: mock(async () => ({ worktreePath })) }),
      timelineEvent: prismaModelMock({ findMany: mock(async () => []) }),
      workflowFile: prismaModelMock(),
      gitHubPullRequest: prismaModelMock(),
    }),
  ),
);
const runtimeStage = mock(async () => null);
mock.module('../../agents/verification/runtime-verification-stage', () => ({
  runRuntimeVerificationStage: runtimeStage,
}));
const realResolver = { ...(await import('../../task/task-resolver')) };
mock.module('../../task/task-resolver', () => ({
  ...realResolver,
  resolvePreferredBaseBranch: async () => 'develop',
}));
// No self-verification job and no self-check record: the state a report task ends in.
const realStore = { ...(await import('../verification-job-store')) };
mock.module('../verification-job-store', () => ({ ...realStore, getLatestJob: async () => null }));
mock.module('../verifier-eligibility', () => ({
  holdIfVerifierIneligible: async () => ({ outcome: 'ok', judgement: { status: 'eligible' } }),
}));
const blockEmptyDiff = mock(async (..._args: unknown[]) => {});
mock.module('../reviewed-empty-diff', () => ({ blockReviewedEmptyDiff: blockEmptyDiff }));
// The publication after the gate: what committing an empty diff reports.
const { isNoChangeCompletion } =
  await import('../../../routes/workflow/workflow-auto-commit-classify');
mock.module('../../../routes/workflow/workflow-auto-commit', () => ({
  isNoChangeCompletion,
  performAutoCommitAndPR: async () => ({
    requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
    autoCommitResult: { success: false, filesChanged: 0 },
  }),
}));
const completeTask = mock(async (..._args: unknown[]) => ({ committed: true, reason: 'ok' }));
mock.module('../requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => {},
  completeReviewedTask: completeTask,
}));
mock.module('../../../routes/workflow/handlers/file-save/verify-commit-pr-side-effects', () => ({
  runVerifyCompletionSideEffects: () => {},
}));
await useUntrackedSpawn();

const { ClaudeCodeAgent } = await import('../../agents/claude-code/agent-core');
const { applySelfCheckHandoff } = await import('../self-check/self-check-apply');
const { runAutomatedVerification } = await import('../../agents/verification/automated-verifier');
const { checkVerifyClaim } = await import('../verify-claim');
const { runVerifyCompletionGate } =
  await import('../../../routes/workflow/handlers/file-save/verify-completion-gate');
const { runVerifyCommitPrPipeline } =
  await import('../../../routes/workflow/handlers/file-save/verify-commit-pr-pipeline');

setDefaultTimeout(60_000);

function makeRepo(): CatalogRepo {
  const repo = makeCatalogRepo(
    { 'package.json': '{"name":"f","private":true}\n', 'src/a.js': 'module.exports = 1;\n' },
    { withScripts: false },
  );
  // Backdated: checkGitDiff counts any commit of the last 5 minutes as the run's work.
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--amend', '--no-edit', '-q'],
    { cwd: repo.dir, env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } },
  );
  return repo;
}

let clean: CatalogRepo;
beforeAll(() => {
  clean = makeRepo();
});
afterAll(() => clean.cleanup());
beforeEach(() => {
  worktreePath = clean.dir;
  workflowStatus = 'in_progress';
  holdAttempt.mockClear();
  runtimeStage.mockClear();
  blockEmptyDiff.mockClear();
});

/** The implementer's run ends having written nothing: the real resolver decides. */
function endImplementerRun(taskId: number): Promise<AgentExecutionResult> {
  const agent = new ClaudeCodeAgent(`a${taskId}`, 'agent');
  type Build = (
    code: number,
    workDir: string,
    startTime: number,
    resolve: (r: AgentExecutionResult) => void,
    taskId: number,
  ) => () => void;
  const build = (agent as unknown as { buildResolveAfterParse: Build }).buildResolveAfterParse;
  return new Promise((resolve) => {
    build.call(agent, 0, worktreePath, Date.now(), resolve, taskId)();
  });
}

const failClosed = mock(async () => {});
const handoff = (taskId: number) => applySelfCheckHandoff(taskId, undefined, failClosed);

// The plan lists verify.md in the changed-files section (row 12 of the task) and a
// criterion names a test: neither may bring a test run back for a declared report.
const verify = (taskId: number, acceptanceCriteria: string[] = []) =>
  runAutomatedVerification(worktreePath, {
    taskId,
    planContent: '## 変更予定ファイル\n\n- `verify.md`\n',
    acceptanceCriteria,
    requireTests: true,
    preferredBaseBranch: 'develop',
  });

const notRunClaim = claimBlock({ tests: { ran: false, failed: 0, passed: null } });
const claimAgainst = (r: Awaited<ReturnType<typeof verify>>) =>
  checkVerifyClaim(notRunClaim, job({ ok: r.ok, unverifiable: r.unverifiable, checks: r.checks }));

const completionGate = (taskId: number) =>
  runVerifyCompletionGate({
    completionReceipt: {
      taskId,
      executionId: null,
      evaluatedUpdatedAt: new Date('2026-12-08T00:00:00Z'),
    } as never,
    taskId,
    fileType: 'verify',
    newStatus: 'verify_done',
    savedContent: '# 検証\n\nPASS\n',
  });

/** Runs `run` against a repository of its own that `arrange` has changed. */
async function changed(arrange: (r: CatalogRepo) => void, run: () => Promise<void>) {
  const repo = makeRepo();
  try {
    arrange(repo);
    worktreePath = repo.dir;
    await run();
  } finally {
    repo.cleanup();
  }
}

describe('report-flow: 宣言あり・変更0件', () => {
  test('調査の実行は失敗にならない', async () => {
    workflowStatus = 'research_done';
    expect(await endImplementerRun(DECLARED)).toMatchObject({ success: true });
  });

  test('実装の実行は失敗にならない', async () => {
    expect(await endImplementerRun(DECLARED)).toMatchObject({ success: true });
  });

  test('記録なしでも proceed', async () => {
    expect(await handoff(DECLARED)).toBe('proceed');
    expect(holdAttempt).not.toHaveBeenCalled();
    expect(failClosed).not.toHaveBeenCalled();
  });

  test('自動検査は runtime を呼ばず証明を出す', async () => {
    const result = await verify(DECLARED, ['t/ok.test.cjs が通る']);
    expect(result.ok).toBe(true);
    expect(runtimeStage).not.toHaveBeenCalled();
    expect(result.checks.find((c) => c.name === 'test')).toMatchObject({ ran: false, ok: true });
    expect(claimAgainst(result)).toEqual(ACCEPTED_WITHOUT_SNAPSHOT);
  });

  test('完了ゲートで止まらない', async () => {
    expect((await completionGate(DECLARED)).verifyGateBlocked).toBe(false);
    expect(blockEmptyDiff).not.toHaveBeenCalled();
  });

  test('公開の段は PR なしで完了にする', async () => {
    const outcome = await runVerifyCommitPrPipeline({
      completionReceipt: { taskId: DECLARED } as never,
      taskId: DECLARED,
      savedContent: '# 検証\n\nPASS\n',
      preferredBaseBranchForVerify: 'develop',
    });
    expect(outcome).toMatchObject({ taskMarkedDone: true, newStatus: 'completed' });
    expect(completeTask.mock.calls[0]?.[2]).toEqual({ cause: 'verify_no_change_confirmed' });
  });
});

describe('report-flow: 宣言あり・変更あり', () => {
  const expectStopped = async () => {
    const result = await verify(DECLARED);
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.name === 'no-change')).toMatchObject({ ok: false });
    expect(claimAgainst(result).kind).toBe('rejected');
    expect((await completionGate(DECLARED)).verifyGateBlocked).toBe(true);
    expect(blockEmptyDiff.mock.calls[0]?.[2]).toBe('report_declared_with_changes');
  };

  test('差分ありは完了ゲートで止まる', async () => {
    await changed((r) => r.write('src/new.js', 'module.exports = 2;\n'), expectStopped);
  });

  test('コミット済みの変更で止まる', async () => {
    await changed((r) => {
      r.git('checkout', '-q', '-b', 'work');
      r.write('src/a.js', 'module.exports = 2;\n');
      r.commit('change');
    }, expectStopped);
  });

  test('文書だけの変更でも止まる', async () => {
    await changed((r) => r.write('docs/report.md', '# report\n'), expectStopped);
  });

  test('後から増えた変更で止まる', async () => {
    await changed(
      () => {},
      async () => {
        expect(await handoff(DECLARED)).toBe('proceed');
        writeFileSync(`${worktreePath}/late.js`, 'module.exports = 3;\n');
        await expectStopped();
      },
    );
  });
});

describe('report-flow: 宣言なしはこれまでどおり', () => {
  test('実装の実行はコードの変更なしで失敗する', async () => {
    expect(await endImplementerRun(UNDECLARED)).toMatchObject({ success: false });
  });

  test('自己検証の記録が無ければ保留する', async () => {
    expect(await handoff(UNDECLARED)).toBe('stop');
    expect(holdAttempt).toHaveBeenCalled();
  });

  test('runtime を呼び、テストを走らせていない申告は拒否する', async () => {
    const result = await verify(UNDECLARED);
    expect(runtimeStage).toHaveBeenCalledTimes(1);
    expect(claimAgainst(result)).toMatchObject({ kind: 'rejected', code: 'tests-not-run' });
  });

  test('完了ゲートは根拠の無い空差分を止める', async () => {
    expect((await completionGate(UNDECLARED)).verifyGateBlocked).toBe(true);
    expect(blockEmptyDiff.mock.calls[0]?.[2]).not.toBe('report_declared_with_changes');
  });
});
