/**
 * Workflow Auto Commit — gate stage
 *
 * Runs the automated verification gate on the saved code, writing its outcome
 * onto the shared publication result. Not responsible for the commit, the base
 * sync or the PR.
 */
import { createLogger } from '../../config/logger';
import { runVerificationGate } from '../../services/agents/verification/verification-gate';
import type { AutoCommitPRResult } from '../../services/workflow/publish/workflow-auto-commit-types';
import { recordGateStop } from '../../services/workflow/publish/verification-stop-record';
import { traceVerifyStage } from '../../services/workflow/verify-stage/stage-recorder';
import { gateEnd } from '../../services/workflow/verify-stage/staged-gate';
import { readHeadRevision } from './workflow-auto-commit-presave';

const log = createLogger('routes:workflow:auto-commit');

/**
 * Gate the saved code and remember which revision passed.
 *
 * @param p - Task, worktree, session and shared result / 入力
 * @returns The result to return immediately, or null to continue / 中断時の結果、継続なら null
 */
export async function runGateStage(p: {
  taskId: number;
  gitCwd: string;
  sessionId?: number;
  result: AutoCommitPRResult;
}): Promise<AutoCommitPRResult | null> {
  const { taskId, gitCwd, result } = p;
  // Automated verification gate — do NOT auto-commit/PR if the agent
  // introduced new lint/type errors. Mirrors the post-execution-review gate so
  // BOTH auto-PR paths are protected (closes the verify.md-triggered gap).
  const gate = await traceVerifyStage(
    taskId,
    'verification_gate',
    () => runVerificationGate(taskId, gitCwd, p.sessionId),
    gateEnd,
  );
  result.verdict = gate.verdict;
  if (!gate.ok) {
    // The local commit above is kept on the task branch together with this
    // diagnosis; nothing is pushed or published.
    log.error(
      { taskId, summary: gate.result?.summary, savedCommit: result.autoCommitResult?.hash },
      '[Workflow] Automated verification failed — holding the local commit, no push/PR',
    );
    const error = `自動検証に失敗しました（${gate.result?.summary ?? 'lint/型エラー'}）。ローカルコミットは保持し、push/PR を中止してタスクをブロックしました。`;
    await recordGateStop(taskId, gate, error);
    return {
      ...result,
      verificationBlocked: true,
      verificationUnverifiable: gate.result?.unverifiable === true || gate.result === null,
      error,
    };
  }

  // The revision the gate verified. Publication must ship exactly this HEAD
  // (or a re-verified one) — see workflow-auto-commit-publish-guard.ts.
  result.verifiedRevision = await readHeadRevision(gitCwd);
  return null;
}
