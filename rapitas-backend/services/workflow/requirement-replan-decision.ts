/**
 * requirement-replan-decision
 *
 * The transactional core behind requirement-replan-commit: every read, guard, CAS and audit row
 * for one server review. Not responsible for the public entry points (requirement-replan-commit)
 * or the exhausted-budget hold (requirement-replan-exhausted).
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { readReviewedPlanPolicy } from './reviewed-plan-policy';
import { withTaskLifecycleLock } from './task-lifecycle-lock';
import {
  replanSnapshotDigest,
  validateReplanEvidence,
  type ReplanSnapshot,
} from './requirement-replan-evidence';
import {
  rejectReplanLifecycle,
  repeatsReplannedRequirement,
  wouldReplanExhaustWindow,
} from './requirement-replan-policy';
import type { ReplanReviewResult } from './requirement-replan-review';
import { THEME_STOP_INTENT } from '../agents/theme-stop-intent';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { recordTaskCompletionTx } from '../notes/deliverables/deliverable-completion';
import { holdExhaustedReplanInTx, notifyReplanExhausted } from './requirement-replan-exhausted';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';

export const REQUIREMENT_REPLAN_CAUSE = 'requirement_evidence_replan';
const STOP_CAUSES = new Set([
  THEME_STOP_INTENT,
  'manual_execution_stop_revert',
  'manual_execution_stop_withdraw',
  'auto_run_stop_revert',
]);

/** Invalid stored specification is an error, not an empty set of requirements. */
export function parseStoredRequirementArray(value: string | null): string[] {
  const parsed: unknown = JSON.parse(value ?? '[]');
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error('Invalid stored requirement array');
  }
  return parsed;
}

/**
 * Re-check a server review against the live task inside one serializable transaction and apply
 * the matching outcome (replan, advance, completion, or the exhausted hold).
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Reviewed task / 対象タスク
 * @param evaluatedUpdatedAt - Task revision the review read / 審査が読んだ版
 * @param review - Server-produced review / サーバー側の審査結果
 * @param completion - Gate being applied; omitted for a replan / 適用する関門
 * @returns Whether something was committed and why / 反映の有無と理由
 */
export async function commitReviewedDecision(
  db: PrismaClient,
  taskId: number,
  evaluatedUpdatedAt: Date,
  review: ReplanReviewResult,
  completion?: {
    cause:
      | 'verify_passed'
      | 'verify_no_change_confirmed'
      | 'conflict_resolution_completed'
      | 'verify_review_admitted'
      | 'verify_side_effect_check';
    sessionId?: number;
    executionId: number | null;
  },
): Promise<{ committed: boolean; reason: string; updatedAt?: Date }> {
  const verdict = review.verdict;
  // Preserve the server review's diagnostic reason. Returning the generic
  // verdict kind made every fail-closed outcome look identical to callers,
  // so an unchanged task could be retried without exposing whether the input
  // was too large, the reviewer was unavailable, or evidence was missing.
  if (verdict.kind === 'unknown') return { committed: false, reason: verdict.reason };
  if (verdict.kind === 'mismatch' && review.snapshotDigest !== verdict.evidence.snapshotDigest) {
    return { committed: false, reason: 'review_digest_mismatch' };
  }
  const outcome = await withTaskLifecycleLock(taskId, () =>
    db.$transaction(
      async (tx) => {
        const task = await tx.task.findUnique({
          where: { id: taskId },
          select: {
            id: true,
            title: true,
            description: true,
            goals: true,
            constraints: true,
            acceptanceCriteria: true,
            status: true,
            workflowStatus: true,
            workflowMode: true,
            updatedAt: true,
            themeId: true,
          },
        });
        if (!task) return { committed: false, reason: 'task_missing' };
        if (
          completion &&
          completion.cause !== 'verify_review_admitted' &&
          task.status === 'done' &&
          task.workflowStatus === 'completed'
        )
          return { committed: false, reason: 'already_completed' };
        const [plan, verify, execution, history, priorReplanRows, theme] = await Promise.all([
          tx.workflowFile.findUnique({
            where: { taskId_fileType: { taskId, fileType: 'plan' } },
            select: { content: true },
          }),
          tx.workflowFile.findUnique({
            where: { taskId_fileType: { taskId, fileType: 'verify' } },
            select: { content: true },
          }),
          // Session ids first: the relation filter scanned AgentExecution on SQLite.
          taskExecutionFilter(tx, taskId).then((ofTask) =>
            ofTask
              ? tx.agentExecution.findFirst({
                  where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
                  orderBy: { id: 'desc' },
                  select: { id: true, status: true, startedAt: true },
                })
              : null,
          ),
          tx.workflowTransition.findFirst({
            // A later unrelated user edit is not a resume and must not hide the stop.
            where: { taskId, cause: { in: [...STOP_CAUSES] } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { cause: true, createdAt: true },
          }),
          tx.workflowTransition.findMany({
            where: { taskId, cause: REQUIREMENT_REPLAN_CAUSE },
            select: { createdAt: true, metadata: true },
          }),
          task.themeId === null
            ? null
            : tx.themeAutoRun.findFirst({
                where: { themeId: task.themeId },
                select: { status: true },
              }),
        ]);
        const priorReplans = priorReplanRows.length;
        // task 956: a same-cause repeat-loop can fire before the absolute
        // budget above is exhausted — see wouldReplanExhaustWindow. Prior rows
        // exclude this replan, so the pending one is counted by the helper (task 1198).
        const windowExhausted = wouldReplanExhaustWindow(
          priorReplanRows.map((r) => ({ createdAtMs: r.createdAt.getTime() })),
          Date.now(),
        );
        const unresumedStop =
          history &&
          STOP_CAUSES.has(history.cause) &&
          (!execution?.startedAt || execution.startedAt <= history.createdAt)
            ? history.cause
            : null;
        const rejected = rejectReplanLifecycle(
          {
            status: task.status,
            workflowStatus: task.workflowStatus,
            updatedAt: task.updatedAt,
            latestExecutionStatus: execution?.status ?? null,
            latestStopCause: unresumedStop,
            themeStatus: theme?.status ?? null,
            priorReplans,
          },
          evaluatedUpdatedAt,
        );
        // task 956/2357: the window early-stop and a repeated requirement share the
        // 'budget_exhausted' outcome of the absolute priorReplans>=3 cap —
        // one unified exit, not a second parallel budget with its own shape.
        const repeated = repeatsReplannedRequirement(priorReplanRows, verdict);
        const effectiveRejected =
          rejected ?? (windowExhausted || repeated ? 'budget_exhausted' : null);
        // A successful review does not consume another replan attempt, but still
        // requires all stop and lifecycle guards, even when Task.updatedAt is unchanged.
        if (
          effectiveRejected &&
          !(verdict.kind === 'no_mismatch' && effectiveRejected === 'budget_exhausted')
        ) {
          const blockedNow =
            effectiveRejected === 'budget_exhausted' &&
            task.status !== 'blocked' &&
            (await holdExhaustedReplanInTx(tx, task, {
              priorReplans,
              windowExhausted,
              reason: verdict.kind === 'mismatch' ? verdict.reason : null,
            }));
          return { committed: false, reason: effectiveRejected, blockedNow };
        }
        if (completion && (execution?.id ?? null) !== completion.executionId)
          return { committed: false, reason: 'execution_superseded' };
        const planPolicy = await readReviewedPlanPolicy(tx, task.workflowMode ?? 'comprehensive');
        if (!verify || (planPolicy.includePlan && !plan))
          return { committed: false, reason: 'artifact_missing' };
        const snapshot: ReplanSnapshot = {
          title: task.title,
          description: task.description ?? '',
          goals: parseStoredRequirementArray(task.goals),
          constraints: parseStoredRequirementArray(task.constraints),
          acceptanceCriteria: parseStoredRequirementArray(task.acceptanceCriteria),
          planPolicy,
          plan: plan?.content ?? '',
          verify: verify.content,
        };
        if (verdict.kind === 'no_mismatch') {
          if (replanSnapshotDigest(snapshot) !== review.snapshotDigest)
            return { committed: false, reason: 'stale_snapshot' };
          if (!completion) return { committed: false, reason: 'no_mismatch' };
          if (await tx.task.count({ where: { parentId: taskId, status: { not: 'done' } } }))
            return { committed: false, reason: 'open_subtasks' };
          if (completion.cause === 'verify_side_effect_check')
            return { committed: false, reason: 'review_current' };
          const verifyOnly = completion.cause === 'verify_review_admitted';
          const updatedAt = new Date();
          const toStatus = verifyOnly ? 'verify_done' : 'completed';
          const changed = await tx.task.updateMany({
            where: {
              id: taskId,
              status: task.status,
              workflowStatus: task.workflowStatus,
              updatedAt: task.updatedAt,
            },
            data: verifyOnly
              ? { workflowStatus: toStatus, updatedAt }
              : { status: 'done', workflowStatus: toStatus, completedAt: updatedAt, updatedAt },
          });
          if (changed.count !== 1) return { committed: false, reason: 'stale_task' };
          // Notes stage 1: the deliverable record shares this completion's transaction and time.
          if (!verifyOnly) await recordTaskCompletionTx(tx, taskId, 'workflow_verify', updatedAt);
          await tx.workflowTransition.create({
            data: {
              taskId,
              fromStatus: task.workflowStatus,
              toStatus,
              actor: 'system',
              cause: completion.cause,
              phase: 'verify',
              sessionId: completion.sessionId,
              metadata: JSON.stringify({
                snapshotDigest: review.snapshotDigest,
                reason: verdict.reason,
              }),
            },
          });
          return verifyOnly
            ? { committed: true, reason: completion.cause, updatedAt }
            : { committed: true, reason: completion.cause };
        }
        const invalid = validateReplanEvidence(snapshot, verdict.evidence);
        if (invalid) return { committed: false, reason: invalid };
        // Persist the exact post-transition generation in the same transaction.
        // Recovery must not guess a fresh authorization from the current task.
        const updatedAt = new Date(Math.max(Date.now(), task.updatedAt.getTime() + 1));
        const updated = await tx.task.updateMany({
          where: {
            id: taskId,
            status: task.status,
            workflowStatus: task.workflowStatus,
            updatedAt: task.updatedAt,
          },
          data: { workflowStatus: 'research_done', updatedAt },
        });
        if (updated.count !== 1) return { committed: false, reason: 'stale_task' };
        // This audit write intentionally does NOT use the best-effort recordTransition helper.
        await tx.workflowTransition.create({
          data: {
            taskId,
            fromStatus: task.workflowStatus,
            toStatus: 'research_done',
            actor: 'system',
            cause: REQUIREMENT_REPLAN_CAUSE,
            phase: 'plan',
            metadata: JSON.stringify({
              attempt: priorReplans + 1,
              max: 3,
              evidence: verdict.evidence,
              snapshot,
              reason: verdict.reason,
              durationMs: review.durationMs,
              tokensUsed: review.tokensUsed,
              modelName: review.modelName,
              resumeReceipt: {
                updatedAt,
                workflowStatus: 'research_done',
                executionId: execution?.id ?? null,
              },
            }),
          },
        });
        return { committed: true, reason: REQUIREMENT_REPLAN_CAUSE };
      },
      { isolationLevel: 'Serializable' },
    ),
  );
  if (outcome.blockedNow) await notifyReplanExhausted(db, taskId);
  const { blockedNow: _blockedNow, ...rest } = outcome;
  return rest;
}
