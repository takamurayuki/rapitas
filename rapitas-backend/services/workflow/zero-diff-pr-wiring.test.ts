import { beforeEach, expect, mock, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { db } from './required-merge-hold.sqlite-fixture';
import { replanSnapshotDigest } from './requirement-replan-evidence';
import { mergeChecks } from '../agents/verification/verifier-project-lint';
import {
  auditCauses,
  executedMeasured,
  executedReport,
  head,
  measured,
  openPr,
  prHead,
  report,
  title,
  transition,
  unknown,
} from './zero-diff-pr-wiring.fixture';

const lookupMeasurement = mock(async () => measured);
mock.module('./verify-claim-loader', () => ({ loadMeasuredVerification: lookupMeasurement }));
const gh = mock(async (_args: string[], _cwd?: string) => JSON.stringify(openPr));
const ghClient = await import('../github/gh-client');
mock.module('../github/gh-client', () => ({ ...ghClient, runGhCommand: gh }));

const isWorktreeRoot = mock(async (_path: string) => true);
mock.module('./verification-worktree', () => ({ isVerificationWorktreeRoot: isWorktreeRoot }));
const readChanges = mock(async () => ({
  files: [] as { path: string }[],
  commits: [],
  branch: 'conflict-task',
  head,
}));
mock.module('./implementation-summary/worktree-changes', () => ({
  readWorktreeChanges: readChanges,
}));
const git = await import('../github/git-exec');
const gitRead = mock(async () => '');
mock.module('../github/git-exec', () => ({ ...git, runGitCommand: gitRead }));

const eligibility = mock(async (_params: { reliefMode: string; phase: string }) => ({
  outcome: 'ok',
}));
mock.module('./verifier-eligibility', () => ({
  holdIfVerifierIneligible: eligibility,
  VERIFIER_ELIGIBILITY_DEFERRED_CAUSE: 'verifier_eligibility_deferred',
  VERIFIER_ELIGIBILITY_SETTLED_CAUSE: 'verifier_eligibility_settled',
}));
const ordinaryGate = mock(async () => ({ allow: true, reason: 'has_changes' }));
mock.module('./completion-gate', () => ({
  evaluateCompletionGate: ordinaryGate,
  researchConcludesNoChange: () => false,
}));
const publish = mock(async () => ({}));
mock.module('../../routes/workflow/workflow-auto-commit', () => ({
  performAutoCommitAndPR: publish,
  isNoChangeCompletion: () => false,
}));
const reviewDiff = mock(async (params: { newStatus: string; verifyGateBlocked: boolean }) => ({
  newStatus: params.newStatus,
  verifyGateBlocked: params.verifyGateBlocked,
  staleVerifyRequest: false,
}));
mock.module('../../routes/workflow/handlers/file-save/verify-adversarial-review', () => ({
  runAdversarialDiffReview: reviewDiff,
}));
const legacyCompletion = mock(async (params: { newStatus: string }) => ({
  newStatus: params.newStatus,
  taskMarkedDone: false,
  autoCommitPRResult: {},
}));
mock.module('../../routes/workflow/handlers/file-save/verify-commit-pr', () => ({
  runVerifyCommitPrCompletion: legacyCompletion,
}));

async function review(taskId: number) {
  const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  const verify = await db.workflowFile.findUniqueOrThrow({
    where: { taskId_fileType: { taskId, fileType: 'verify' } },
  });
  const execution = await db.agentExecution.findFirst({
    where: { session: { config: { taskId } } },
    orderBy: { id: 'desc' },
  });
  const snapshotDigest = replanSnapshotDigest({
    title: task.title,
    description: task.description ?? '',
    goals: [],
    constraints: [],
    acceptanceCriteria: [],
    planPolicy: { mode: 'standard', includePlan: true },
    plan: '計画',
    verify: verify.content,
  });
  return {
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: {
      taskId,
      executionId: execution?.id ?? null,
      evaluatedUpdatedAt: task.updatedAt,
      review: { snapshotDigest, verdict: { kind: 'no_mismatch', reason: '適合' } },
    },
  };
}
mock.module('./requirement-replan-service', () => ({
  attemptRequirementReplan: (_db: unknown, taskId: number) => review(taskId),
}));

const { handleSaveFile } = await import('../../routes/workflow/handlers/workflow-handlers-files');
const { saveAPIVerify } = await import('./workflow-api-executor-verify');
const { resolveVerifyPhaseStatus } = await import('./workflow-cli-executor-verify-gate');
const { validateOutputWithMeasured } = await import('./workflow-cli-executor-helpers');
const { reserveVerifyReview } = await import('./verify-review-pending');

async function fixture(overrides: { title?: string; githubPrId?: number | null } = {}) {
  const theme = await db.theme.create({
    data: {
      name: '競合解消試験',
      repositoryUrl: 'https://github.com/owner/repo.git',
      defaultBranch: 'develop',
    },
  });
  const task = await db.task.create({
    data: {
      title,
      description: 'PR #42 の競合を解消する。機能追加は本タスクの対象外。',
      githubPrId: 99,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      workflowMode: 'standard',
      themeId: theme.id,
      ...overrides,
    },
  });
  await db.workflowFile.create({
    data: { taskId: task.id, fileType: 'plan', content: '計画', sha256: 'plan', sizeBytes: 6 },
  });
  const config = await db.developerModeConfig.create({ data: { taskId: task.id } });
  const session = await db.agentSession.create({
    data: { configId: config.id, worktreePath: tmpdir(), status: 'running' },
  });
  const execution = await db.agentExecution.create({
    data: { sessionId: session.id, command: 'execute', status: 'running' },
  });
  return { task, session, execution };
}

async function put(taskId: number, content = report) {
  const set = { status: 200 };
  const response = await handleSaveFile({
    params: { taskId: String(taskId), fileType: 'verify' },
    body: { content, language: 'ja' },
    set,
  });
  expect(set.status).toBe(200);
  return response;
}

async function prepareCli() {
  const { task, session } = await fixture();
  await db.workflowFile.create({
    data: {
      taskId: task.id,
      fileType: 'verify',
      content: report,
      sha256: 'verify',
      sizeBytes: Buffer.byteLength(report),
    },
  });
  const validation = await validateOutputWithMeasured(task.id, 'verify', report);
  expect(validation).toMatchObject({ ok: true, zeroDiffClaim: { prNumber: 42, sha: head } });
  return {
    taskId: task.id,
    transition,
    session,
    currentWfStatus: 'in_progress',
    fileContent: report,
    validation,
    resolvedWorktreePath: tmpdir(),
  };
}

const taskState = (id: number) =>
  db.task.findUniqueOrThrow({
    where: { id },
    select: { status: true, workflowStatus: true },
  });

const audit = (taskId: number) =>
  db.workflowTransition.findMany({
    where: {
      taskId,
      cause: { in: auditCauses },
    },
    orderBy: { id: 'asc' },
  });

beforeEach(() => {
  for (const spy of [
    gh,
    gitRead,
    readChanges,
    eligibility,
    reviewDiff,
    publish,
    ordinaryGate,
    legacyCompletion,
    lookupMeasurement,
  ]) {
    spy.mockClear();
  }
});

test('正常な空差分の実測で CLI の本文検証が通過する', async () => {
  const { task } = await fixture();
  expect(await validateOutputWithMeasured(task.id, 'verify', report)).toMatchObject({ ok: true });
});

test.each([
  ['失敗申告', report.replace('"overall":"success"', '"overall":"failure"'), measured],
  ['主張の実行 ID が不一致', report.replace('zero-diff-run', 'other-run'), measured],
  ['主張の SHA が不一致', report.replace(head, prHead), measured],
  ['実測が不合格', report, { job: { ...measured.job!, ok: false } }],
  ['実測が計測不能', report, { job: { ...measured.job!, unverifiable: true } }],
  [
    'テスト実行済みだが件数なし',
    report.replace('"ran":false', '"ran":true'),
    {
      job: { ...measured.job!, checks: [{ ...mergeChecks('test', []), ran: true }] },
    },
  ],
  [
    'テスト計測が不確定',
    report,
    {
      job: { ...measured.job!, checks: [{ ...mergeChecks('test', []), indeterminate: true }] },
    },
  ],
  ['失敗の判定行', report.replace('検証成功。', '❌ 検証失敗'), measured],
  ['必須節が欠落', report.replace('## チェックリスト', '## その他'), measured],
] as const)('%s に限定例外を適用しない', async (_label, content, job) => {
  const { task } = await fixture();
  lookupMeasurement.mockResolvedValueOnce(job);
  const validation = await validateOutputWithMeasured(task.id, 'verify', content);
  expect(validation.ok).toBe(false);
  expect(validation.zeroDiffClaim).toBeUndefined();
  expect(gh).not.toHaveBeenCalled();
});

test('HTTP 保存ではマージ済みの UNKNOWN を根拠付きで完了する', async () => {
  const { task } = await fixture({ githubPrId: null });
  const merged = {
    ...openPr,
    state: 'MERGED',
    mergeable: 'UNKNOWN',
    mergeStateStatus: 'UNKNOWN',
    mergedAt: '2026-12-02T00:00:00Z',
  };
  for (let i = 0; i < 2; i++) {
    gh.mockImplementationOnce(async () => {
      expect(await taskState(task.id)).toEqual({
        status: 'in-progress',
        workflowStatus: 'in_progress',
      });
      return JSON.stringify(merged);
    });
  }
  expect(await put(task.id)).toMatchObject({
    workflowStatus: 'completed',
    reviewOutcome: 'passed',
  });
  const rows = await audit(task.id);
  expect(rows.map((r) => r.cause)).toEqual([
    'zero_diff_pr_verified',
    'conflict_resolution_completed',
  ]);
  expect(JSON.parse(rows[0].metadata!)).toMatchObject({
    prNumber: 42,
    headRefOid: prHead,
    worktreeHead: head,
    runId: 'zero-diff-run',
    measuredSha: head,
    state: 'MERGED',
  });
  expect(gh).toHaveBeenCalledTimes(2);
  expect(reviewDiff).not.toHaveBeenCalled();
  expect(legacyCompletion).not.toHaveBeenCalled();
});

test('HTTP 保存後に適格性で保留されれば完了しない', async () => {
  const { task } = await fixture();
  eligibility.mockResolvedValueOnce({ outcome: 'deferred' });
  expect(await put(task.id)).toMatchObject({
    workflowStatus: 'in_progress',
    reviewOutcome: 'deferred',
  });
  expect(await audit(task.id)).toEqual([]);
  expect(gh).toHaveBeenCalledTimes(1);
  expect(legacyCompletion).not.toHaveBeenCalled();
});

test('初期確認と保存後審査の間に差分が増えると、例外を破棄して止める', async () => {
  const { task } = await fixture();
  eligibility.mockImplementationOnce(async () => {
    // 候補の確認後、完了直前の GitHub 応答を待つ間に変更が入る。
    gh.mockImplementationOnce(async () => {
      readChanges.mockResolvedValueOnce({
        files: [{ path: 'late.ts' }],
        branch: 'conflict-task',
        head,
        commits: [],
      });
      return JSON.stringify(openPr);
    });
    return { outcome: 'ok' };
  });
  expect(await put(task.id)).toMatchObject({
    workflowStatus: 'in_progress',
    reviewOutcome: 'blocked',
  });
  expect((await audit(task.id)).map((r) => r.cause)).toEqual(['verify_no_changes']);
  expect(legacyCompletion).not.toHaveBeenCalled();
});

test.each([
  ['定型外', { title: '資料を更新' }, []],
  ['差分あり', {}, [{ path: 'changed.ts' }]],
] as const)('HTTP の%sは従来の完了処理へ戻る', async (_label, overrides, files) => {
  const { task } = await fixture(overrides);
  if (files.length > 0) {
    readChanges.mockResolvedValueOnce({
      files: [...files],
      branch: 'conflict-task',
      head,
      commits: [],
    });
  }
  lookupMeasurement.mockResolvedValueOnce(executedMeasured);
  expect(await put(task.id, executedReport)).toMatchObject({
    workflowStatus: 'verify_done',
    reviewOutcome: 'passed',
  });
  expect(legacyCompletion).toHaveBeenCalledTimes(1);
  expect(legacyCompletion.mock.calls[0][0]).toMatchObject({
    taskId: task.id,
    fileType: 'verify',
    newStatus: 'verify_done',
    verifyGateBlocked: false,
    savedContent: executedReport,
  });
  expect((await audit(task.id)).map((r) => r.cause)).toEqual(['verify_review_admitted']);
  expect(gh).not.toHaveBeenCalled();
});

test.each([true, false])('API は HTTP 保存と同じ確認結果を返す（取得成功 %s）', async (success) => {
  const { task, session, execution } = await fixture();
  // 1回目は本文検証の確認。取得失敗は完了直前の確認で起こす。
  if (!success) {
    gh.mockImplementationOnce(async () => JSON.stringify(openPr));
    gh.mockRejectedValueOnce(new Error('GitHub 取得失敗'));
  }
  const result = await saveAPIVerify({
    taskId: task.id,
    transition,
    content: report,
    output: report,
    language: 'ja',
    modelName: 'claude-opus-5-5',
    executionTimeMs: 1,
    executionId: execution.id,
    sessionId: session.id,
  });
  expect(result).toMatchObject({ success, status: success ? 'completed' : 'in_progress' });
  expect((await audit(task.id)).map((r) => r.cause)).toEqual(
    success ? ['zero_diff_pr_verified', 'conflict_resolution_completed'] : ['verify_no_changes'],
  );
  // 本文検証と完了直前の2回。保存がつながっていなければ状態は変わらない。
  expect(gh).toHaveBeenCalledTimes(2);
  expect(await taskState(task.id)).toMatchObject(
    success ? { status: 'done', workflowStatus: 'completed' } : { workflowStatus: 'in_progress' },
  );
  expect(gh.mock.calls[0]?.[0]).toEqual([
    'pr',
    'view',
    '42',
    '--repo',
    'github.com/owner/repo',
    '--json',
    'number,state,mergedAt,mergeable,mergeStateStatus,headRefOid',
  ]);
  expect(publish).not.toHaveBeenCalled();
  expect(legacyCompletion).not.toHaveBeenCalled();
});

test.each([true, false])(
  'CLI は競合の確認を通常ゲートより先に処理する（確認成功 %s）',
  async (success) => {
    const params = await prepareCli();
    if (!success) gh.mockRejectedValueOnce(new Error('GitHub 取得失敗'));
    expect(await resolveVerifyPhaseStatus(params)).toBe(success ? 'completed' : 'in_progress');
    expect((await audit(params.taskId)).map((r) => r.cause)).toEqual(
      success ? ['zero_diff_pr_verified', 'conflict_resolution_completed'] : ['verify_no_changes'],
    );
    expect(eligibility).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'after_run',
        reliefMode: 'evaluate',
      }),
    );
    expect(ordinaryGate).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  },
);

test('HTTP の審査を待つ CLI は先に完了した審査結果を返す', async () => {
  const params = await prepareCli();
  const release = reserveVerifyReview(params.taskId)!;
  try {
    const waiting = resolveVerifyPhaseStatus(params);
    await db.task.update({
      where: { id: params.taskId },
      data: { status: 'done', workflowStatus: 'completed' },
    });
    release();
    expect(await waiting).toBe('completed');
    expect(await audit(params.taskId)).toEqual([]);
    expect(gh).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
});

test('根拠だけ保存された後に実行が止まれば、完了 CAS は書き込まない', async () => {
  const params = await prepareCli();
  await db.$executeRawUnsafe(`
    CREATE TRIGGER stop_after_audit AFTER INSERT ON WorkflowTransition
    WHEN NEW.cause = 'zero_diff_pr_verified'
    BEGIN UPDATE AgentExecution SET status = 'cancelled' WHERE id = NEW.executionId; END
  `);
  try {
    await expect(resolveVerifyPhaseStatus(params)).rejects.toThrow('execution');
    expect(await taskState(params.taskId)).toEqual({
      status: 'in-progress',
      workflowStatus: 'in_progress',
    });
    expect((await audit(params.taskId)).map((r) => r.cause)).toEqual(['zero_diff_pr_verified']);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS stop_after_audit');
  }
});

test('同じ検証を並行して処理しても完了遷移は1件だけ', async () => {
  const params = await prepareCli();
  await Promise.allSettled([resolveVerifyPhaseStatus(params), resolveVerifyPhaseStatus(params)]);
  const rows = await audit(params.taskId);
  expect(rows[0].cause).toBe('zero_diff_pr_verified');
  expect(rows.filter((r) => r.cause === 'conflict_resolution_completed')).toHaveLength(1);
  expect(await taskState(params.taskId)).toEqual({ status: 'done', workflowStatus: 'completed' });
});

test('CLI の PR 未作成処理はブロック理由を遷移1件に記録する', async () => {
  const { task, session } = await fixture();
  const { blockVerifyWithoutRequiredPr } = await import('./workflow-cli-executor-pr-missing-block');
  await blockVerifyWithoutRequiredPr({
    taskId: task.id,
    workflowStatus: 'in_progress',
    actor: 'verifier',
    sessionId: session.id,
    prError: '',
  });
  expect(await taskState(task.id)).toEqual({ status: 'blocked', workflowStatus: 'in_progress' });
  const rows = await db.workflowTransition.findMany({ where: { taskId: task.id } });
  expect(rows.map((row) => row.cause)).toEqual(['verify_pr_not_created']);
  expect(JSON.parse(rows[0].metadata!)).toMatchObject({
    reason: 'PRが作成されませんでした',
    taskStatusTo: 'blocked',
  });
});

// 各経路は実時間の5秒待ちを2回挟む(本文検証と完了直前)。
test('UNKNOWN の直後でも CLI の本文検証が通過する', async () => {
  gh.mockImplementationOnce(unknown);
  const params = await prepareCli();
  gh.mockImplementationOnce(unknown);
  expect(await resolveVerifyPhaseStatus(params)).toBe('completed');
  expect(gh).toHaveBeenCalledTimes(4); // 本文検証と完了直前が各2回
}, 15_000);

test('UNKNOWN の直後でも HTTP 保存は完了直前まで通過する', async () => {
  const { task } = await fixture();
  gh.mockImplementationOnce(unknown)
    .mockImplementationOnce(async () => JSON.stringify(openPr))
    .mockImplementationOnce(unknown); // 3回目が完了直前の確認
  expect(await put(task.id)).toMatchObject({ workflowStatus: 'completed' });
  expect(gh).toHaveBeenCalledTimes(4);
}, 15_000);
