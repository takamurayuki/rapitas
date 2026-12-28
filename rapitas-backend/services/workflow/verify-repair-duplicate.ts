/**
 * verify-repair-duplicate
 *
 * Recognises a verify rejection that arrives for the SAME code after a repair
 * bounce while no implementer has run yet (tasks 1863/1864), and records it as
 * `verify_repair_duplicate` instead of a second `verify_repair`, so the attempt
 * budget and non-convergence judgement only advance when an implementer had a
 * chance to fix something. It does not decide whether a verdict is a failure.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import { withTaskLifecycleLock } from './task-lifecycle-lock';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';
import { notDelegatedActivity, notDelegatedTransition } from './delegated-answer-marker';
import { saveCommittedRepairFeedback } from './verify-repair-feedback-save';
import { sanitizeRepairReason } from './verify-repair-feedback-content';
import { parseVerifyClaim } from './verify-claim';
import { CLAIM_MISSING_REASON } from './verify-claim-unreadable';
import {
  foldDuplicateReasons,
  isRepairStopped,
  classifyDuplicate,
  verifierStartedAfterImplementer,
  implementerActiveSince,
  readPriorDuplicateReasons,
} from './verify-repair-duplicate-support';

const log = createLogger('workflow:verify-repair-duplicate');

/** How the reason of a repair raised only for a missing claim begins. */
const CLAIM_MISSING_REASON_PREFIX = CLAIM_MISSING_REASON.slice(
  0,
  CLAIM_MISSING_REASON.indexOf(':') + 1,
);

/** Transition cause for a rejection folded into the repair already in flight. */
export const VERIFY_REPAIR_DUPLICATE_CAUSE = 'verify_repair_duplicate';

export interface DuplicateRepairInput {
  taskId: number;
  updatedAt: Date;
  workflowStatus: string | null;
  /** Latest implementer-side execution id when the verdict was evaluated. */
  executionId: number | null;
  reason: string;
  verifyContent: string;
  findings?: unknown[];
}

/** Transition cause for a stale verdict that arrived after an implementer started. */
export const VERIFY_REPAIR_LATE_CAUSE = 'verify_repair_late_result';

export type DuplicateRepairResult =
  | { handled: false }
  | { handled: true; kind: 'duplicate'; newStatus: string; updatedAt: Date }
  | { handled: true; kind: 'late' };

/** SHA a verify.md claims, or null when it has no readable claim. */
function claimSha(content: unknown): string | null {
  if (typeof content !== 'string') return null;
  const parsed = parseVerifyClaim(content);
  return parsed.kind === 'ok' ? parsed.claim.sha : null;
}

/**
 * The reason to store: the reason of the repair already in flight, plus this
 * verdict's reason when the first one did not already say it.
 *
 * @param baseReason - Reason stored with the original bounce / 最初の差し戻しの理由
 * @param reason - Reason of the late verdict / 後から来た判定の理由
 * @returns Composed reason and whether something was added / 合成した理由と追記の有無
 */
export function composeDuplicateReason(
  baseReason: string,
  reason: string,
): { reason: string; appended: boolean } {
  const extra = sanitizeRepairReason(reason).trim();
  if (!extra || sanitizeRepairReason(baseReason).includes(extra))
    return { reason: baseReason, appended: false };
  return {
    reason: `${baseReason}\n\n追加の未達（実装役の着手前に届いた指摘）：${extra}`,
    appended: true,
  };
}

/**
 * Fold the verdict into the repair in flight when it targets the same code and
 * no implementer ran since that repair. Everything happens in one Serializable
 * transaction; any doubt returns `handled:false` so the normal path counts it.
 *
 * @param db - Prisma client / Prisma クライアント
 * @param input - The verdict and the task version it was evaluated against / 判定と評価時のタスク版
 * @returns Whether the verdict was recorded as a duplicate / 重複として記録したか
 */
export async function commitDuplicateRepair(
  db: PrismaClient,
  input: DuplicateRepairInput,
): Promise<DuplicateRepairResult> {
  if (input.executionId === null) return { handled: false };
  const { taskId } = input;
  return withTaskLifecycleLock(taskId, () =>
    db.$transaction(
      async (tx): Promise<DuplicateRepairResult> => {
        const task = await tx.task.findUnique({
          where: { id: taskId },
          select: { status: true, workflowStatus: true, updatedAt: true },
        });
        if (
          !task ||
          task.status !== 'in-progress' ||
          task.workflowStatus !== input.workflowStatus ||
          task.updatedAt.getTime() !== input.updatedAt.getTime()
        )
          return { handled: false };
        const ofTask = await taskExecutionFilter(tx, taskId);
        const latest = ofTask
          ? await tx.agentExecution.findFirst({
              where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              select: { id: true },
            })
          : null;
        if (latest?.id !== input.executionId) return { handled: false };
        // NOTE: The normal path refuses a stopped execution (execution_stopped); do not touch it here.
        if (await isRepairStopped(tx, taskId, input.executionId)) return { handled: false };

        // NOTE: Same window boundary as the budget — a reset makes older bounces irrelevant.
        const activity = await tx.activityLog.findFirst({
          where: {
            taskId,
            action: { in: ['task_retried', 'acceptance_criteria_changed'] },
            AND: [notDelegatedActivity],
          },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
        const boundary = await tx.workflowTransition.findFirst({
          where: {
            taskId,
            cause: { in: ['question_resolved', 'plan_invalid_replan'] },
            AND: [notDelegatedTransition],
          },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
        const starts = [activity?.createdAt, boundary?.createdAt].filter((d): d is Date => !!d);
        const windowStart = starts.length
          ? new Date(Math.max(...starts.map((d) => d.getTime())))
          : null;
        const base = await tx.workflowTransition.findFirst({
          where: {
            taskId,
            cause: 'verify_repair',
            ...(windowStart ? { createdAt: { gt: windowStart } } : {}),
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        if (!base) return { handled: false };
        // NOTE: A re-run verifier has a new execution id, so the id cannot tell whether an implementer
        // worked in between; implementerActiveSince reads the implementer's own traces instead.
        if (!ofTask) return { handled: false };
        const started = await implementerActiveSince(tx, taskId, base);
        let meta: Record<string, unknown> = {};
        try {
          meta = JSON.parse(base.metadata ?? '{}') as Record<string, unknown>;
        } catch {
          // NOTE: A damaged base row only matters to a duplicate, which needs its attempt and reason.
        }
        const baseSha = claimSha(meta.verifyContent);
        const newSha = claimSha(input.verifyContent);
        const baseClaimMissing =
          typeof meta.reason === 'string' && meta.reason.startsWith(CLAIM_MISSING_REASON_PREFIX);
        const kind = classifyDuplicate({ started, baseSha, newSha, baseClaimMissing });
        if (kind === 'count') return { handled: false };
        const baseAttempt = Number(meta.attempt);
        const sha = newSha ?? baseSha;

        if (kind === 'late') {
          if (input.workflowStatus === null) return { handled: false };
          // NOTE: A verifier that started after the implementer judges the repaired code; its
          // failure is a new bounce even though the uncommitted repair leaves the sha unchanged.
          if (await verifierStartedAfterImplementer(tx, taskId, base, input.executionId))
            return { handled: false };
          // NOTE: The implementer owns the task now; touch neither its status, the repair count nor
          // the instruction. The row has no `attempt` key and is not `verify_repair`, so it is never counted.
          await tx.workflowTransition.create({
            data: {
              taskId,
              executionId: input.executionId,
              fromStatus: input.workflowStatus,
              toStatus: input.workflowStatus,
              actor: 'system',
              phase: 'verify',
              cause: VERIFY_REPAIR_LATE_CAUSE,
              metadata: JSON.stringify({
                ...(Number.isSafeInteger(baseAttempt) ? { repairAttempt: baseAttempt } : {}),
                duplicateOf: base.id,
                reason: input.reason,
                duplicateReason:
                  'An implementer started after the repair; this verdict is a stale result and changes nothing.',
                shaReadable: !!(baseSha && newSha),
                ...(sha ? { sha } : {}),
                ...(input.findings ? { findings: input.findings } : {}),
              }),
            },
          });
          log.info({ taskId }, '[verify-repair] Stale verdict after implementer start, recorded');
          return { handled: true, kind: 'late' };
        }

        if (!Number.isSafeInteger(baseAttempt) || typeof meta.reason !== 'string')
          return { handled: false };
        const verify = await tx.workflowFile.findUnique({
          where: { taskId_fileType: { taskId, fileType: 'verify' } },
          select: { content: true, sha256: true, sizeBytes: true },
        });
        if (verify && verify.content !== input.verifyContent) return { handled: false };

        const composed = foldDuplicateReasons(
          meta.reason,
          await readPriorDuplicateReasons(tx, taskId, base.id),
          input.reason,
          composeDuplicateReason,
        );
        const newStatus = base.toStatus;
        const updatedAt = new Date(Math.max(Date.now(), input.updatedAt.getTime() + 1));
        const changed = await tx.task.updateMany({
          where: {
            id: taskId,
            status: 'in-progress',
            workflowStatus: input.workflowStatus,
            updatedAt: input.updatedAt,
          },
          data: { workflowStatus: newStatus, updatedAt },
        });
        if (changed.count !== 1) return { handled: false };
        // NOTE: The late save replaced verify.md, so the original instruction block is rebuilt too.
        await saveCommittedRepairFeedback(
          tx,
          taskId,
          composed.reason,
          input.verifyContent,
          baseAttempt,
          verify,
        );
        await tx.workflowTransition.create({
          data: {
            taskId,
            executionId: input.executionId,
            fromStatus: input.workflowStatus,
            toStatus: newStatus,
            actor: 'system',
            phase: 'verify',
            cause: VERIFY_REPAIR_DUPLICATE_CAUSE,
            // NOTE: `repairAttempt`, not `attempt` — attempt-bearing rows are counted as bounces.
            metadata: JSON.stringify({
              repairAttempt: baseAttempt,
              duplicateOf: base.id,
              reason: input.reason,
              duplicateReason:
                'Same code as the repair in flight and no implementer ran since; not counted as another repair.',
              appendedToFeedback: composed.appended,
              accumulatedCount: composed.accumulatedCount,
              ...(newSha ? { sha: newSha } : {}),
              ...(input.findings ? { findings: input.findings } : {}),
            }),
          },
        });
        log.info({ taskId, repairAttempt: baseAttempt }, '[verify-repair] Duplicate not counted');
        return { handled: true, kind: 'duplicate', newStatus, updatedAt };
      },
      { isolationLevel: 'Serializable' },
    ),
  );
}
