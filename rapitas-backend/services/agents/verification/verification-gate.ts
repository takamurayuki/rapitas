/**
 * verification-gate
 *
 * Shared hard gate around runAutomatedVerification, used by BOTH auto-PR paths
 * (post-execution-review and the verify.md-triggered performAutoCommitAndPR) so
 * neither can publish a PR when the agent introduced new lint/type errors.
 *
 * On a new failure it marks the task `blocked` (and the session `failed` with
 * the evidence) and returns ok:false. A verifier crash is unverifiable, not a
 * pass: publishing must wait until verification can run successfully.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import {
  runAutomatedVerification,
  requiresTestsForTask,
  type VerificationResult,
} from './automated-verifier';
import { readWorkflowFile } from '../../workflow/workflow-file-utils';
import { parsePlanFiles } from './scope-check';
import { parseSpecArray } from '../../../utils/common/spec-array';
import { submitConcern } from '../../memory/concern-backlog-service';
import { blockTaskForVerification } from './verification-gate-block';
import { resolvePreferredBaseBranch } from '../../task/task-resolver';
import { findReusableGatePass } from '../../workflow/verification-gate-reuse';

const log = createLogger('agents:verification-gate');

// NOTE: Re-exported so verification-retry and existing mocks keep importing it from here.
export { blockTaskForVerification };

/**
 * Loads plan.md content for the scope check. Best-effort: a missing plan
 * (lightweight mode) or a resolution failure simply disables the scope check
 * rather than affecting the gate.
 *
 * @param taskId - Task whose plan to load / 対象タスク
 * @returns plan.md content or null / plan.md の内容
 */
export async function loadPlanContent(taskId: number): Promise<string | null> {
  try {
    return (await readWorkflowFile(taskId, 'plan')) || null;
  } catch {
    return null;
  }
}

/**
 * Protected-path TEST files a plan-less (lightweight) task declares in its
 * own spec. The tamper tripwire otherwise fails every lightweight task that
 * touches a test under a protected directory — even when the operator wrote
 * that file into the task (task 867, 2026-09-06: 8 identical bounces). Only
 * `*.test.ts(x)` paths qualify; production gate code stays hard-blocked.
 *
 * @param specText - Title, description, goals, constraints, acceptance criteria joined / タスク仕様の文面
 * @returns Test-file paths to allow for the tamper check / tamper 許可パス
 */
export function protectedTestPathsFromSpec(specText: string): string[] {
  return parsePlanFiles(specText).filter((f) => /\.test\.tsx?$/.test(f));
}

export interface GateOutcome {
  /** True when verification permits publishing. Crashes never open the gate. */
  ok: boolean;
  /** The verification result, or null when the verifier could not run. */
  result: VerificationResult | null;
  /**
   * Three-way verdict (task 1099), propagated from `result.verdict`. A
   * verifier crash yields `'fail'`, never `'unknown'` — see
   * `verificationCrashResult`.
   */
  verdict: 'pass' | 'fail' | 'unknown';
  /** Run id of the earlier passing run adopted instead of re-running the checks. */
  reusedFromRunId?: string;
}

/** Tooling failures cannot establish correctness or justify code-repair retries. */
export function verificationCrashResult(): VerificationResult {
  return {
    ok: false,
    unverifiable: true,
    changedFiles: [],
    checks: [],
    summary:
      'Automated verification could not complete; restore the verifier and rerun verification.',
    verdict: 'fail',
  };
}

/**
 * Files concerns for pre-existing test failures found during triage. Non-fatal:
 * failures to submit are logged and swallowed so the gate outcome is unaffected.
 * Uses dedupKey `test-baseline:<file>` (task-independent) so the same failing
 * test is filed only once regardless of how many tasks trigger verification.
 *
 * @param taskId - Task whose verification found the failures / 発見タスク
 * @param result - Verification result containing triage data / 検証結果
 */
async function reportPreExistingFailures(
  taskId: number,
  result: VerificationResult,
): Promise<void> {
  const testCheck = result.checks.find((c) => c.name === 'test');
  const preExisting = testCheck?.preExistingFailures;
  if (!preExisting || preExisting.length === 0) return;
  for (const file of preExisting) {
    await submitConcern({
      title: `既存テスト失敗: ${file}`,
      detail: `テストファイル \`${file}\` はエージェントの変更以前から失敗していました。タスク #${taskId} の検証中に検出されました。`,
      type: 'bug',
      severity: 'high',
      location: file,
      originTaskId: taskId,
      source: 'verification-triage',
      dedupKey: `test-baseline:${file}`,
    }).catch((err: unknown) =>
      log.warn({ err, file }, 'Failed to submit pre-existing failure concern (non-fatal)'),
    );
  }
}

/**
 * Files concerns for test failures whose attribution was INDETERMINATE (the
 * merge-base baseline comparison failed even after retries). The gate does
 * not block on these (task 659) — the concern backlog is where the signal
 * lands so a persistently broken baseline infra is still noticed. Kept
 * separate from reportPreExistingFailures: "known old breakage" and "could
 * not tell" carry different severities and wording. Non-fatal, and dedupKey
 * `test-triage-indeterminate:<file>` is task-independent so repeated infra
 * flakiness on the same file does not pile up concerns.
 *
 * @param taskId - Task whose verification hit the indeterminate triage / 発見タスク
 * @param result - Verification result containing triage data / 検証結果
 */
export async function reportIndeterminateTriage(
  taskId: number,
  result: VerificationResult,
): Promise<void> {
  const testCheck = result.checks.find((c) => c.name === 'test');
  const indeterminate = testCheck?.indeterminateFailures;
  if (!indeterminate || indeterminate.length === 0) return;
  for (const file of indeterminate) {
    await submitConcern({
      title: `テスト失敗の帰責判定不能: ${file}`,
      detail: `テストファイル \`${file}\` はタスク #${taskId} の検証中に失敗しましたが、merge-base ベースライン worktree の作成/セットアップが再試行後も失敗したため、本変更に起因する失敗か既存の失敗かを判定できませんでした。ゲートはブロックしていません。ベースライン比較インフラ（worktree 作成 / setup-worktree.cjs）の健全性を確認してください。`,
      type: 'other',
      severity: 'medium',
      location: file,
      originTaskId: taskId,
      source: 'verification-triage',
      dedupKey: `test-triage-indeterminate:${file}`,
    }).catch((err: unknown) =>
      log.warn({ err, file }, 'Failed to submit indeterminate triage concern (non-fatal)'),
    );
  }
}

/**
 * Runs the automated lint/typecheck gate on a worktree.
 *
 * @param taskId - Task being verified / 検証対象タスク
 * @param worktreePath - The agent's git worktree / エージェントの worktree
 * @param sessionId - Session to fail on a gate block, if known / 失敗にするセッション
 * @returns Gate outcome (ok + result) / ゲート結果
 */
export async function runVerificationGate(
  taskId: number,
  worktreePath: string,
  sessionId?: number,
): Promise<GateOutcome> {
  const planContent = await loadPlanContent(taskId);
  // Bug-fix tasks must ship a reproducing/regression test: a fix that changes
  // no test is exactly the leaky gate SWT-Bench / UTBoost measured (R4).
  const task = await prisma.task
    .findUnique({
      where: { id: taskId },
      select: {
        title: true,
        description: true,
        goals: true,
        constraints: true,
        acceptanceCriteria: true,
      },
    })
    .catch(() => null);
  const requireTests = requiresTestsForTask(`${task?.title ?? ''}\n${task?.description ?? ''}`);
  const specText = [
    task?.title ?? '',
    task?.description ?? '',
    ...parseSpecArray(task?.goals),
    ...parseSpecArray(task?.constraints),
    ...parseSpecArray(task?.acceptanceCriteria),
  ].join('\n');
  const tamperAllowlist = planContent ? undefined : protectedTestPathsFromSpec(specText);
  // The worktree's ACTUAL fork point, not a guess — see automated-verifier.ts's
  // diffBaseRef doc comment (task 506: a guess-only base can land on a stale
  // branch and misread unrelated pre-existing commits as this task's own
  // out-of-scope/tampering changes, false-failing this HARD gate).
  // NOTE: theme.defaultBranch, not AgentExecutionConfig.targetBranch alone
  // (task 511: that table is empty for the autonomous pipeline) — see
  // resolvePreferredBaseBranch's doc comment.
  const preferredBaseBranch = await resolvePreferredBaseBranch(taskId);
  // NOTE: Same lint/typecheck/tests ran up to three times per verify round on
  // unchanged code (task 1829). Only a passing run on an identical fingerprint is adopted.
  const reused = await findReusableGatePass(taskId, worktreePath, planContent, tamperAllowlist);
  const result =
    reused?.result ??
    (await runAutomatedVerification(worktreePath, {
      planContent,
      tamperAllowlist,
      requireTests,
      preferredBaseBranch,
      taskId,
    }).catch((err): VerificationResult => {
      log.error({ err, taskId }, 'Automated verification crashed — blocking gate');
      return verificationCrashResult();
    }));

  // Report pre-existing / indeterminate failures as concerns before the gate
  // verdict is applied. Runs regardless of ok/NG so concerns are filed even
  // when the gate passes (an indeterminate triage ALWAYS passes — task 659).
  await reportPreExistingFailures(taskId, result);
  await reportIndeterminateTriage(taskId, result);

  if (result.ok) {
    log.info(
      { taskId, summary: result.summary, reusedFrom: reused?.runId },
      'Automated verification passed',
    );
    return {
      ok: true,
      result,
      verdict: result.verdict,
      ...(reused ? { reusedFromRunId: reused.runId } : {}),
    };
  }

  await blockTaskForVerification(taskId, result, sessionId);
  return { ok: false, result, verdict: result.verdict };
}
