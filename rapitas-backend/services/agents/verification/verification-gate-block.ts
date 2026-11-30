/**
 * verification-gate-block
 *
 * The hold the verification gate puts on a task: the blocked write with its reason row, and the
 * failed session carrying the evidence. Not responsible for running verification
 * (verification-gate does that).
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { renderVerificationMarkdown, type VerificationResult } from './automated-verifier';
import { writeBlockedStatusDurable } from '../../workflow/durable-blocked-write';
import type { BlockedTaskReason } from '../../workflow/blocked-task-write';
import { VERIFICATION_GATE_BLOCKED_CAUSE } from '../../workflow/blocked-write-causes';
import { VERIFICATION_UNVERIFIABLE_HOLD_CAUSE } from '../../workflow/blocked-task-policy';

const log = createLogger('agents:verification-gate');

/**
 * Marks a task blocked (and its session failed with the verification evidence)
 * after the automated checks found new lint/type errors. Exposed so the retry
 * loop can use it once retries are exhausted.
 *
 * @param taskId - Task to block / ブロックするタスク
 * @param result - The failing verification result / 失敗した検証結果
 * @param sessionId - Session to fail, if known / 失敗にするセッション
 */
export async function blockTaskForVerification(
  taskId: number,
  result: VerificationResult,
  sessionId?: number,
): Promise<void> {
  log.error(
    { taskId, sessionId, summary: result.summary },
    'Automated verification failed — blocking',
  );
  // DURABLE WRITE: `status: 'blocked'` is the terminal action that actually
  // stops the self-repair retry loop (verification-retry.ts reads task status
  // via this same block path). A bare `.catch(() => warn)` here used to let
  // the write silently no-op, leaving the task looking un-blocked to any
  // downstream automation even though verification genuinely failed.
  await writeBlockedStatusDurable({
    taskId,
    log,
    source: 'verification-gate',
    reason: buildHoldReason(result, sessionId),
    notification: {
      title: '検証失敗タスクのブロック処理に失敗',
      message: `タスク #${taskId} は自動検証に失敗しましたが、ブロック状態として記録できませんでした。手動で確認してください。`,
    },
  });
  if (sessionId !== undefined) {
    await markSessionFailedDurable(sessionId, taskId, result);
  }
}

/**
 * A check that could not run (runtime harness drift / quarantine) is an
 * infrastructure hold, excluded from blind auto-retry until a manual retry
 * opens a new window. A verifier crash (no check evidence at all) is left
 * retryable, so it gets the ordinary gate cause.
 */
function buildHoldReason(result: VerificationResult, sessionId?: number): BlockedTaskReason {
  const base = {
    reason: `自動検証を通過できなかったため停止しました: ${result.summary}`,
    actor: 'system' as const,
    source: 'verification-gate',
    phase: 'verify',
  };
  const metadata = { summary: result.summary, sessionId: sessionId ?? null };
  const unverifiable = result.checks.filter((c) => c.unverifiable);
  if (!result.unverifiable || unverifiable.length === 0) {
    return { ...base, cause: VERIFICATION_GATE_BLOCKED_CAUSE, metadata };
  }
  return {
    ...base,
    cause: VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
    // The blocked-task passes search this row by these stages; keep them as they were.
    rowStatus: { fromStatus: null, toStatus: 'blocked' },
    // The details, not just the names. `runtime=UNVERIFIED` says a check
    // could not run; it does not say why, and the why is already sitting in
    // `details` (the launch log tail included). Measured 2026-10-18
    // (#1058): eleven tasks accumulated on an unrunnable `start` command,
    // and the pnpm error behind it reached nothing anyone reads — it
    // surfaced once, quoted inside a review judge's prose. Truncated
    // because a launch log tail is unbounded and this row is read by the UI.
    metadata: {
      ...metadata,
      unverifiableChecks: unverifiable.map((c) => c.name),
      unverifiableDetails: unverifiable.map((c) => ({
        name: c.name,
        details: (c.details ?? '').slice(0, 2000),
      })),
    },
  };
}

/**
 * Marks a session `failed` with the verification evidence, retrying once on
 * failure. Mirrors `writeBlockedStatusDurable`'s retry-once pattern: without
 * it, a swallowed write here left the session stuck `running` with no active
 * process even though the task itself was correctly blocked above.
 *
 * @param sessionId - Session to fail / 失敗にするセッション
 * @param taskId - Owning task, for log context / ログ用のタスクID
 * @param result - The failing verification result / 失敗した検証結果
 */
async function markSessionFailedDurable(
  sessionId: number,
  taskId: number,
  result: VerificationResult,
): Promise<void> {
  const data = {
    status: 'failed' as const,
    completedAt: new Date(),
    errorMessage: `自動検証に失敗しました（${result.summary}）。${result.unverifiable ? '検証環境の問題により正しさを確認できません。検証環境を復旧して再検証してください。' : '検証で問題が検出されました。'}worktree は保持しています。\n\n${renderVerificationMarkdown(result)}`,
  };
  const attempt = () =>
    prisma.agentSession
      .update({ where: { id: sessionId }, data })
      .then(() => true)
      .catch(() => false);

  if (await attempt()) return;
  log.warn({ taskId, sessionId }, 'Failed to mark session failed — retrying once');
  if (await attempt()) return;
  log.error(
    { taskId, sessionId },
    'Failed to mark session failed twice — session may remain stuck running',
  );
}
