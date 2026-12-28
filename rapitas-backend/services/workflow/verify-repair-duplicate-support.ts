/**
 * verify-repair-duplicate-support
 *
 * Helpers for verify-repair-duplicate: folding every late reason of one repair
 * into a single instruction text, and the stop guard the normal repair path
 * also applies. It does not write anything.
 */
import type { Prisma } from '../../generated/prisma-postgres';
import { THEME_STOP_INTENT } from '../agents/theme-stop-intent';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';

/**
 * Fold the reasons of the duplicates already recorded for a repair, then the new
 * one, onto the repair's own reason. Each step keeps only what the text lacks.
 *
 * @param baseReason - Reason stored with the original bounce / 最初の差し戻しの理由
 * @param priorReasons - Reasons of earlier duplicates, oldest first / 先行する重複の理由（古い順）
 * @param reason - Reason of the late verdict / 今回の理由
 * @param compose - Single-step composer / 1段の合成関数
 * @returns Final reason, whether this verdict added text, and how many extras the text holds / 最終の理由・追記の有無・累積数
 */
export function foldDuplicateReasons(
  baseReason: string,
  priorReasons: string[],
  reason: string,
  compose: (base: string, extra: string) => { reason: string; appended: boolean },
): { reason: string; appended: boolean; accumulatedCount: number } {
  let text = baseReason;
  let count = 0;
  for (const prior of priorReasons) {
    const step = compose(text, prior);
    text = step.reason;
    if (step.appended) count += 1;
  }
  const last = compose(text, reason);
  return {
    reason: last.reason,
    appended: last.appended,
    accumulatedCount: count + (last.appended ? 1 : 0),
  };
}

/**
 * Reasons of the duplicates recorded against one base repair, oldest first.
 * Rows whose metadata cannot be read are skipped.
 *
 * @param tx - Transaction client / トランザクション
 * @param taskId - Task id / タスクID
 * @param baseId - Id of the base `verify_repair` transition / 基準の遷移ID
 * @returns Raw reasons / 理由の一覧
 */
export async function readPriorDuplicateReasons(
  tx: Prisma.TransactionClient,
  taskId: number,
  baseId: number,
): Promise<string[]> {
  const rows = await tx.workflowTransition.findMany({
    where: { taskId, cause: 'verify_repair_duplicate', id: { gt: baseId } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { metadata: true },
  });
  const reasons: string[] = [];
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata ?? '{}') as Record<string, unknown>;
      if (Number(meta.duplicateOf) === baseId && typeof meta.reason === 'string')
        reasons.push(meta.reason);
    } catch {
      // A damaged row must not send every later duplicate down the counting path.
    }
  }
  return reasons;
}

/**
 * True when the normal repair path (`commitVerifyRepair`) would refuse because
 * the execution or theme was stopped.
 *
 * NOTE: Mirrors the stop checks of verify-repair-commit.ts; keep them in step.
 *
 * @param tx - Transaction client / トランザクション
 * @param taskId - Task id / タスクID
 * @param executionId - The latest execution / 最新の実行
 * @returns Whether the repair must not be touched / 触ってはいけないか
 */
export async function isRepairStopped(
  tx: Prisma.TransactionClient,
  taskId: number,
  executionId: number,
): Promise<boolean> {
  const execution = await tx.agentExecution.findUnique({
    where: { id: executionId },
    select: { status: true, startedAt: true },
  });
  if (['canceled', 'cancelled', 'canceling', 'cancelling'].includes(execution?.status ?? ''))
    return true;
  const stop = await tx.workflowTransition.findFirst({
    where: {
      taskId,
      cause: {
        in: [
          THEME_STOP_INTENT,
          'manual_execution_stop_revert',
          'manual_execution_stop_withdraw',
          'auto_run_stop_revert',
        ],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { createdAt: true },
  });
  if (stop && (!execution?.startedAt || execution.startedAt <= stop.createdAt)) return true;
  const task = await tx.task.findUnique({ where: { id: taskId }, select: { themeId: true } });
  if (task?.themeId == null) return false;
  const theme = await tx.themeAutoRun.findFirst({
    where: { themeId: task.themeId },
    select: { status: true },
  });
  return !!theme && ['stopping', 'paused'].includes(theme.status);
}

/**
 * Whether an implementer has started, is running, or finished since the repair
 * was made. Any sign counts, because a started implementer owns the task and a
 * verdict about the old code must not rewind it.
 *
 * NOTE: Three independent signs, since no single row marks an implementer start:
 * its completion transition, a running/just-started queue item in the implement
 * phase, and an implementer-session execution that started after the repair.
 * A verifier that is still running does not trip any of them.
 *
 * @param tx - Transaction client / トランザクション
 * @param taskId - Task id / タスクID
 * @param base - The repair in flight (id and creation time) / 進行中の差し戻し
 * @returns True when an implementer has been active since the repair / 修正後に実装役が動いたか
 */
export async function implementerActiveSince(
  tx: Prisma.TransactionClient,
  taskId: number,
  base: { id: number; createdAt: Date },
): Promise<boolean> {
  const completed = await tx.workflowTransition.findFirst({
    where: {
      taskId,
      id: { gt: base.id },
      cause: { startsWith: 'phase_completed:implementer' },
    },
    select: { id: true },
  });
  if (completed) return true;
  const items = await tx.workflowQueueItem.findMany({
    where: { taskId, currentPhase: 'implement' },
    select: { status: true, startedAt: true },
  });
  if (
    items.some(
      (i) => i.status === 'running' || (i.startedAt != null && i.startedAt >= base.createdAt),
    )
  )
    return true;
  // NOTE: Only the session mode names the role (`workflow-implementer`). The command is free text
  // (a verifier's prompt can quote the plan and say "implementer"), and createdAt is not a start:
  // a row can be created before the repair and start after it, or stay pending and never start.
  const ofImplementer = await taskExecutionFilter(tx, taskId, { mode: 'workflow-implementer' });
  if (!ofImplementer) return false;
  const started = await tx.agentExecution.findFirst({
    where: { ...NOT_REVIEW_COST_ROW, ...ofImplementer, startedAt: { gte: base.createdAt } },
    select: { id: true },
  });
  return started !== null;
}

/**
 * Whether the verdict comes from a verifier that started after the implementer
 * took the repair, i.e. it judges the repaired code and is not a stale result.
 *
 * NOTE: The sha cannot tell this. The implementer leaves its repair uncommitted
 * (the commit is a post-verify stage), so the verdict before and after the repair
 * name the same commit. Without this check every failure after a repair was
 * recorded as a stale result and the verifier ran again without end (task 1894,
 * 2026-12-09).
 *
 * @param tx - Transaction client / トランザクション
 * @param taskId - Task id / タスクID
 * @param base - The repair in flight (creation time) / 進行中の差し戻し
 * @param executionId - The task's latest execution, which saved the verdict / 判定を保存した最新の実行
 * @returns True when a verifier started at or after the implementer's start / 実装役の着手以降に始まった検証役か
 */
export async function verifierStartedAfterImplementer(
  tx: Prisma.TransactionClient,
  taskId: number,
  base: { createdAt: Date },
  executionId: number,
): Promise<boolean> {
  const ofImplementer = await taskExecutionFilter(tx, taskId, { mode: 'workflow-implementer' });
  if (!ofImplementer) return false;
  const implementer = await tx.agentExecution.findFirst({
    where: { ...NOT_REVIEW_COST_ROW, ...ofImplementer, startedAt: { gte: base.createdAt } },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    select: { startedAt: true },
  });
  if (!implementer?.startedAt) return false;
  const saver = await tx.agentExecution.findUnique({
    where: { id: executionId },
    select: { startedAt: true, session: { select: { mode: true } } },
  });
  return (
    saver?.session?.mode === 'workflow-verifier' &&
    saver.startedAt != null &&
    saver.startedAt >= implementer.startedAt
  );
}

/** How a verdict for the same task relates to the repair in flight. */
export type DuplicateKind = 'duplicate' | 'late' | 'count';

/**
 * The six-row table of task 1888: who may have worked since the repair (started)
 * against whether both verdicts name the same commit.
 *
 * - not started, same code: `duplicate` (fold into the repair)
 * - not started, code differs or a sha is unreadable: `count` (the safe side)
 * - started, same code or a sha is unreadable: `late` (a stale result; change nothing),
 *   unless a verifier started after the implementer (verifierStartedAfterImplementer): then it counts
 * - started, code differs: `count` (new code, a real new failure)
 *
 * @param input.started - An implementer started since the repair / 修正後に実装役が着手したか
 * @param input.baseSha - Sha recorded by the repair, or null if unreadable / 基準の sha
 * @param input.newSha - Sha claimed by this verdict, or null if unreadable / 今回の sha
 * @param input.baseClaimMissing - The repair was only for a missing claim / 基準の差し戻しが申告の欠落だけか
 * @returns The treatment / 扱い
 */
export function classifyDuplicate(input: {
  started: boolean;
  baseSha: string | null;
  newSha: string | null;
  baseClaimMissing?: boolean;
}): DuplicateKind {
  // NOTE: A repair raised only because verify.md had no claim has no sha by definition. With no
  // implementer since, nothing could change the code, so the verifier's corrected save is the
  // same round (2348, 12-28: it was counted as one more repair).
  if (input.baseClaimMissing && !input.started && input.newSha) return 'duplicate';
  const readable = !!input.baseSha && !!input.newSha;
  if (readable && input.baseSha !== input.newSha) return 'count';
  if (input.started) return 'late';
  return readable ? 'duplicate' : 'count';
}
