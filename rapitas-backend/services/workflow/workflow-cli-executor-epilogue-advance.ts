/**
 * Workflow CLI Executor Epilogue — Advance
 *
 * The status writes of a CLI phase epilogue: the forward-only advance of a
 * phase that produced its file (status, task.status, invariants, transition
 * record, missing_file repair) and of the implementer phase, which has none.
 * Not responsible for deciding whether to advance or for the critic and
 * approval steps (workflow-cli-executor-epilogue.ts).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import type { RoleTransition } from './workflow-types';
import { recordTransition, type TransitionActor } from './transition-recorder';
import { checkWorkflowInvariants } from './workflow-invariants';
import { WF_STATUS_RANK } from './workflow-cli-executor-helpers';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

/**
 * Write a phase's forward advance to `transition.nextStatus` and record it.
 * The caller has already checked that the move is forward and not over a
 * question pause.
 *
 * @param params - Task, transition, session, status before and artifact / 入力一式
 */
export async function writeForwardAdvance(params: {
  taskId: number;
  transition: RoleTransition;
  session: { id: number };
  currentWfStatus: string;
  fileContent: string;
}): Promise<void> {
  const { taskId, transition, session, currentWfStatus, fileContent } = params;
  // Advance FORWARD only. Never regress a status the HTTP handler already
  // advanced (e.g. plan auto-approved → plan_approved).
  await prisma.task.update({
    where: { id: taskId },
    data: { workflowStatus: transition.nextStatus },
  });
  // reconcileTaskStatusBeforeRun flips task.status off 'todo' before the
  // agent starts, but the startup reaper (lifecycle-manager) can revert
  // it back to 'todo' mid-run on a backend restart — the epilogue only
  // used to touch workflowStatus, so a restart landing in that window
  // left workflowStatus advanced while status stayed 'todo' (task #706).
  // Conditional on the DB row (not a caller snapshot) so 'blocked'/'done'
  // set concurrently by another actor is never clobbered.
  await prisma.task.updateMany({
    where: { id: taskId, status: 'todo' },
    data: { status: 'in-progress' },
  });
  const violations = await checkWorkflowInvariants(taskId);
  await recordTransition({
    taskId,
    fromStatus: currentWfStatus,
    toStatus: transition.nextStatus,
    actor: transition.role as TransitionActor,
    cause: `phase_completed:${transition.role}`,
    phase: transition.outputFile ?? transition.role,
    sessionId: session.id,
    metadata: {
      outputFile: transition.outputFile,
      chars: fileContent.length,
    },
    invariantViolation: violations.length > 0,
    invariantMessage:
      violations.length > 0
        ? violations.map((v) => `${v.code}:${v.message}`).join(' | ')
        : undefined,
  });
  // Task 766: attempt missing_file self-repair AFTER the transition
  // above is recorded (auto-run path counterpart to status-transition.ts).
  const missingFileViolation = violations.find((v) => v.code === 'missing_file');
  if (missingFileViolation) {
    const { repairMissingFile } = await import('./invariant-repair');
    await repairMissingFile(taskId, missingFileViolation).catch((err) => {
      log.warn({ err, taskId }, '[WorkflowCLIExecutor] repairMissingFile threw — failing open');
      return { repaired: false as const };
    });
  }
}

/**
 * Advance a phase without an output file (the implementer), forward only.
 *
 * @param params - Task, transition, session, status before and run success / 入力一式
 */
export async function advanceNoOutputPhase(params: {
  taskId: number;
  transition: RoleTransition;
  session: { id: number };
  currentWfStatus: string;
  effectiveSuccess: boolean;
}): Promise<void> {
  const { taskId, transition, session, currentWfStatus, effectiveSuccess } = params;
  if (!effectiveSuccess || currentWfStatus === transition.nextStatus) return;
  if (
    // NOTE: Same forward-only rule as the outputFile path — but this
    // no-outputFile (implementer) epilogue historically had NO guard at all
    // and blindly stamped nextStatus. Observed twice on task 551: it clobbered
    // a live question pause (awaiting_question → in_progress, orphaning
    // question.md) and later un-did a legitimate completion (completed →
    // in_progress on a stale re-run). awaiting_question must be checked
    // explicitly because its rank is 0 — a rank comparison alone reads the
    // pause as "behind" and advances straight over it.
    currentWfStatus !== 'awaiting_question' &&
    (WF_STATUS_RANK[transition.nextStatus] ?? 0) > (WF_STATUS_RANK[currentWfStatus] ?? 0)
  ) {
    await prisma.task.update({
      where: { id: taskId },
      data: { workflowStatus: transition.nextStatus },
    });
    // Same status-desync backstop as the outputFile branch (task #706)
    // — this no-outputFile (implementer) path advances workflowStatus too.
    await prisma.task.updateMany({
      where: { id: taskId, status: 'todo' },
      data: { status: 'in-progress' },
    });
    await recordTransition({
      taskId,
      fromStatus: currentWfStatus,
      toStatus: transition.nextStatus,
      actor: transition.role as TransitionActor,
      cause: `phase_completed:${transition.role}`,
      phase: transition.outputFile ?? transition.role,
      sessionId: session.id,
      metadata: { outputFile: transition.outputFile ?? null },
    });
    return;
  }
  log.info(
    { taskId, role: transition.role, currentWfStatus, nextStatus: transition.nextStatus },
    '[WorkflowCLIExecutor] Skipping phase-completion status write — task is paused or already past this phase',
  );
}
