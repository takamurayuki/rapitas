/**
 * verify-self-repair-entry
 *
 * Small decisions around a repair bounce: which verdicts cannot be repaired,
 * the shape of the result, and the status the implementer re-enters from.
 * Bouncing itself stays in verify-self-repair.ts, which re-exports these.
 */
import { prisma } from '../../config/database';

/**
 * A verdict whose ONLY failing gate is the anti-tampering tripwire. The
 * implementer cannot make a protected path unprotected, so bouncing it back
 * repeats the identical failure: task 867 (2026-09-06) looped 8 times over
 * three hours on `tamper=NG(1)` with lint/type/test/format all green.
 *
 * @param reason - Verdict summary as recorded on the verify transition / 判定要約
 * @returns True when tamper is the sole failing gate / tamper 単独失敗なら true
 */
export function isTamperOnlyVerdict(reason: string): boolean {
  if (!/tamper=NG/.test(reason)) return false;
  return !/\b(lint|typecheck|test|format|coverage|scope|runtime|schema-change)=NG/.test(reason);
}

export interface VerifyRepairResult {
  /** True when the workflow was bounced back to implement (caller must NOT block). */
  bounced: boolean;
  /** The workflowStatus to set so the implementer re-runs (when bounced). */
  newStatus?: string;
  /** 1-based attempt number for this bounce. */
  attempt?: number;
  /**
   * True when the bounce was skipped because the workflow already moved past
   * the evaluated status (stale verdict — e.g. a re-verify passed meanwhile).
   * Callers must treat this as "do nothing": neither bounce NOR block.
   */
  stale?: boolean;
  /** True when this call already recorded its own terminal transition (non-convergence cutoff) — callers must skip their own `verify_validation_failed` record to avoid double-recording (task 705). */
  cutoffRecorded?: boolean;
}

/**
 * Resolve the implementer's ENTRY status for a task: `plan_approved` when a
 * plan.md exists (standard/comprehensive), else `research_done` (lightweight) —
 * matching buildTransitions(). Setting workflowStatus to this makes the runner
 * re-run implement → verify.
 *
 * @param taskId - Task id / タスクID
 * @returns The status to bounce to / 戻す先のstatus
 */
export async function resolveImplementEntryStatus(
  taskId: number,
): Promise<'plan_approved' | 'research_done'> {
  const plan = await prisma.workflowFile.findFirst({
    where: { taskId, fileType: 'plan' },
    select: { id: true },
  });
  return plan ? 'plan_approved' : 'research_done';
}
