/**
 * blocked-task-escalation
 *
 * One-shot escalation for blocked tasks excluded from blind auto-retry
 * (task 615), followed by a periodic re-escalation for whatever the one-shot
 * leaves unresolved (task 703 — the one-shot alone let task 666 sit silent
 * for 39 hours): says WHAT is needed (human answer / task split / manual
 * investigation), records it durably, and never repeats within the same
 * window. The permanent idempotency gate is a `blocked_escalated`
 * WorkflowTransition row — unread notification dedup alone re-fires after the
 * user reads (and that was the "abandoned blocked tasks" hole). Not
 * responsible for deciding WHO is excluded — that is blocked-task-policy's
 * classification.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import type { BlockedExclusionReason } from './blocked-task-policy';
import { BLOCKED_REESCALATION_INTERVAL_MS } from './blocked-task-policy';
import { buildResumeQuestion, loadConditionState } from './resume-condition';
import { buildNotificationI18n } from '../communication/notification-i18n';
import { REASON_COPY } from './blocked-task-escalation-copy';

type PrismaClientInstance = InstanceType<typeof PrismaClient>;

const log = createLogger('blocked-task-escalation');

/** Transition cause that permanently marks a task as escalated. */
export const BLOCKED_ESCALATED_CAUSE = 'blocked_escalated';

/**
 * Transition cause recorded for each periodic re-escalation past the first.
 * Deliberately distinct from {@link BLOCKED_ESCALATED_CAUSE} so the permanent
 * one-shot gate in {@link escalateBlockedTask} stays untouched — re-escalation
 * is a separate, repeatable mechanism layered next to it, not a change to it.
 */
export const BLOCKED_REESCALATED_CAUSE = 'blocked_reescalated';

/**
 * Escalate one excluded blocked task, exactly once per task unless `repeatable`.
 *
 * Sends one notification saying what the task needs (an answer, a split or a
 * manual look), then records the `blocked_escalated` transition that gates
 * every later call. No concern is filed.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param task - Blocked task (id/title/themeId). / 対象タスク
 * @param reason - Exclusion classification. / 除外理由
 * @param nowMs - Current time (ms). / 現在時刻
 * @param detail - Case-specific evidence appended to the notification message
 *          (e.g. which criterion was flagged how many times — the static
 *          REASON_COPY cannot carry that). / 個別根拠文
 * @param workflowStatus - The task's actual workflowStatus at escalation time,
 *          when the caller has it on hand. Recorded as the transition's
 *          fromStatus/toStatus instead of the hardcoded `'blocked'` literal,
 *          which is not a valid workflowStatus value (task.status and
 *          workflowStatus are distinct columns) and misled a prior incident
 *          investigation (task 770). Omitted callers keep the old behavior. /
 *          エスカレーション時点の実際の workflowStatus（省略時は従来通り）
 * @param options - `repeatable` skips the one-per-task gate: a stop the implementer
 *          cannot fix (task 1797) must reach the person every time. / 毎回通知するか
 * @returns true when escalated now; false when already escalated (or the
 *          idempotency check failed — fail-closed against duplicates). / 実施有無
 */
export async function escalateBlockedTask(
  prisma: PrismaClientInstance,
  task: { id: number; title: string; themeId: number | null },
  reason: BlockedExclusionReason,
  nowMs: number,
  detail?: string,
  workflowStatus?: string | null,
  options?: { repeatable?: boolean },
): Promise<boolean> {
  // Permanent idempotency gate. A count failure escalates NOTHING — repeating
  // a notification is worse than deferring it to the next cycle.
  if (!options?.repeatable) {
    let already: number;
    try {
      already = await prisma.workflowTransition.count({
        where: { taskId: task.id, cause: BLOCKED_ESCALATED_CAUSE },
      });
    } catch {
      return false;
    }
    if (already >= 1) return false;
  }

  const copy = REASON_COPY[reason];
  // Task 1290: the ONE structured question that can release this stop (none for non-resumable reasons).
  const rq = buildResumeQuestion(reason);
  const resumeQuestion = rq.kind === 'question' ? rq : null;

  // Best-effort side effect: a notification failure must not abort the
  // escalation — the transition below still marks it handled. The row is created directly
  // (auto-run-notifications pattern): createNotification's NotificationType
  // union doesn't carry these escalation-specific types.
  try {
    await prisma.notification.create({
      data: {
        type: copy.notificationType,
        title: 'ブロックされたタスクが対応待ちです',
        message: `#${task.id}「${task.title}」は自動再試行の対象外です（理由: ${reason}）。${copy.needs}${detail ? ` ${detail}` : ''}${resumeQuestion ? ` 再開条件の質問: ${resumeQuestion.text}` : ''}`,
        link: `/tasks?taskId=${task.id}`,
        metadata: JSON.stringify({
          taskId: task.id,
          reason,
          source: 'blocked_escalation',
          resumeQuestion: resumeQuestion && {
            text: resumeQuestion.text,
            spec: resumeQuestion.spec,
          },
          i18n: buildNotificationI18n('blocked_escalation', {
            taskId: task.id,
            taskTitle: task.title,
            reason,
            detail: detail ? ` ${detail}` : '',
          }),
        }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId: task.id, reason }, '[blocked-escalation] notification failed');
  }

  // NOTE: This used to also file a concern ("blocked タスク #N が自動再試行の対象外のまま
  // 滞留"). Retired 2026-12-05: 88 of 99 sat open — the task's own blocked status
  // and this notification already say it, so the concern was only backlog noise.

  await recordTransition({
    taskId: task.id,
    fromStatus: workflowStatus ?? 'blocked',
    toStatus: workflowStatus ?? 'blocked',
    actor: 'system',
    cause: BLOCKED_ESCALATED_CAUSE,
    metadata: { reason },
  }).catch(() => {});
  log.info({ taskId: task.id, reason }, '[blocked-escalation] escalated blocked task');
  return true;
}

/**
 * Re-notify for a blocked task that is STILL unresolved a full
 * {@link BLOCKED_REESCALATION_INTERVAL_MS} after its most recent escalation
 * (first `blocked_escalated` or a prior `blocked_reescalated`). Unlike
 * {@link escalateBlockedTask} this is not a permanent one-shot gate — it fires
 * again every time the interval elapses, bounding how long a task can sit
 * silently blocked (task 703: task 666 went 39 hours unresolved past its one
 * escalation). Notification only — no concern re-filing, since the original
 * escalation's concern already exists under a permanent dedupKey and re-filing
 * would double up on that mechanism (plan.md §設計判断の根拠).
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param task - Blocked task (id/title/themeId). / 対象タスク
 * @param reason - Exclusion classification (reused for notification copy). / 除外理由
 * @param nowMs - Current time (ms). / 現在時刻
 * @param thresholdMs - Re-escalation interval, injectable for tests. / 再エスカレーション間隔
 * @param workflowStatus - The task's actual workflowStatus at re-escalation
 *          time, when the caller has it on hand. Recorded as the transition's
 *          fromStatus/toStatus instead of the hardcoded `'blocked'` literal
 *          (see {@link escalateBlockedTask}). Omitted callers keep the old
 *          behavior. / エスカレーション時点の実際の workflowStatus（省略時は従来通り）
 * @returns true when re-escalated now; false when not yet due (or the lookup
 *          failed — fail-closed, matching escalateBlockedTask). / 実施有無
 */
export async function reescalateIfOverdue(
  prisma: PrismaClientInstance,
  task: { id: number; title: string; themeId: number | null },
  reason: BlockedExclusionReason,
  nowMs: number,
  thresholdMs: number = BLOCKED_REESCALATION_INTERVAL_MS,
  workflowStatus?: string | null,
): Promise<boolean> {
  let last: { createdAt: Date } | null;
  try {
    last = await prisma.workflowTransition.findFirst({
      where: {
        taskId: task.id,
        cause: { in: [BLOCKED_ESCALATED_CAUSE, BLOCKED_REESCALATED_CAUSE] },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
  } catch {
    return false;
  }
  // No prior escalation at all means the one-shot gate hasn't fired yet this
  // cycle (or ever) — that path owns the first notification, not this one.
  if (!last) return false;
  const elapsedMs = nowMs - last.createdAt.getTime();
  if (elapsedMs < thresholdMs) return false;
  // Task 1290: an active approved condition means the next retry pass handles it — a re-notification would be noise.
  const cond = await loadConditionState(
    prisma,
    { id: task.id, status: 'blocked', workflowStatus: workflowStatus ?? null },
    nowMs,
  ).catch(() => null);
  if (cond?.state === 'active') return false;

  const copy = REASON_COPY[reason];
  const hours = Math.floor(elapsedMs / (60 * 60 * 1000));
  try {
    await prisma.notification.create({
      data: {
        type: copy.notificationType,
        title: 'ブロックされたタスクが対応待ちです（継続）',
        message: `#${task.id}「${task.title}」はエスカレーション後も${hours}時間解決されていません（理由: ${reason}）。${copy.needs}`,
        link: `/tasks?taskId=${task.id}`,
        metadata: JSON.stringify({
          taskId: task.id,
          reason,
          source: 'blocked_reescalation',
          i18n: buildNotificationI18n('blocked_escalation_reescalated', {
            taskId: task.id,
            taskTitle: task.title,
            reason,
            hours,
          }),
        }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId: task.id, reason }, '[blocked-escalation] re-notification failed');
  }

  await recordTransition({
    taskId: task.id,
    fromStatus: workflowStatus ?? 'blocked',
    toStatus: workflowStatus ?? 'blocked',
    actor: 'system',
    cause: BLOCKED_REESCALATED_CAUSE,
    metadata: { reason },
  }).catch(() => {});
  log.info(
    { taskId: task.id, reason, hours },
    '[blocked-escalation] re-escalated overdue blocked task',
  );
  return true;
}

/**
 * Count blocked tasks that have been escalated and still await attention —
 * the "対応待ちの blocked タスク" number (task 615 requirement 2: the abandoned
 * set must be countable without new schema).
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @returns Number of still-blocked escalated tasks. / 対応待ちblocked件数
 */
export async function countEscalatedBlocked(prisma: PrismaClientInstance): Promise<number> {
  try {
    const rows = await prisma.workflowTransition.findMany({
      where: { cause: BLOCKED_ESCALATED_CAUSE },
      select: { taskId: true },
      distinct: ['taskId'],
    });
    const ids = rows.map((r) => r.taskId).filter((id): id is number => id != null);
    if (ids.length === 0) return 0;
    return await prisma.task.count({ where: { id: { in: ids }, status: 'blocked' } });
  } catch {
    return 0;
  }
}
