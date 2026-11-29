/**
 * Workflow CLI Executor Post-Processing
 *
 * Runs after a phase's status has been resolved: cleans up stray root-level
 * workflow files, flips the AgentExecution row from post_processing to
 * completed for investigation phases, emits the deferred timeline event, and
 * auto-advances the workflow to the next phase. Not responsible for status
 * resolution itself (see workflow-cli-executor-epilogue).
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { cleanupRootWorkflowFiles } from './workflow-file-utils';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';

// NOTE: Same logger name as the executor body — keeps the observed log `name`
// field identical after the file split.
const log = createLogger('workflow-cli-executor');

/**
 * The phase run a deferred `agent_execution_completed` event belongs to: the
 * session's newest execution that is NOT a jury cost row. The jury runs
 * before this event on the verify path and records its spend under the same
 * session; without the filter the event named the cost row and, having no
 * agentConfig, attributed the run to 'codex' (G2 review item 2).
 *
 * @param sessionId - The phase's AgentSession / フェーズのセッション
 * @returns Execution id and agent type, or null / 実行IDとエージェント種別
 */
export async function findCompletionEventExecution(
  sessionId: number,
): Promise<{ id: number; agentConfig: { agentType: string } | null } | null> {
  return prisma.agentExecution
    .findFirst({
      where: { sessionId, ...NOT_REVIEW_COST_ROW },
      orderBy: { createdAt: 'desc' },
      select: { id: true, agentConfig: { select: { agentType: true } } },
    })
    .catch(() => null);
}

/**
 * Publish a CI-repair fix before the verifier (no-op outside a round). An
 * unexpected error stops the round: the fix may be unpublished, and a verifier
 * started anyway would judge the stale failed head (1585).
 *
 * @param taskId - Task whose implementer succeeded / 実装担当が終わったタスク
 * @returns True when the next phase may start / 次の段階へ進んでよければ true
 */
async function publishCiRepairFixDefault(taskId: number): Promise<boolean> {
  try {
    const { publishCiRepairFixBeforeVerify } = await import('./ci-repair-round');
    return await publishCiRepairFixBeforeVerify(taskId);
  } catch (err) {
    log.error({ err, taskId }, '[WorkflowCLIExecutor] CI-repair publication crashed');
    // NOTE: Task 1599 R1 — was `return true`, which let a crash start the verifier.
    return false;
  }
}

/** The implementer's self-check handoff (task 1583); a crash is failed closed by the caller. */
async function selfCheckHandoffDefault(taskId: number): Promise<'proceed' | 'stop'> {
  const { applySelfCheckHandoff } = await import('./self-check/self-check-apply');
  return applySelfCheckHandoff(taskId);
}

/** Fail closed after a handoff crash (task 1583 F1): release + block. Never throws. */
async function selfCheckFailClosedDefault(taskId: number, err: unknown): Promise<void> {
  try {
    const { failClosedHandoff } = await import('./self-check/self-check-block');
    await failClosedHandoff(taskId, 'postprocess', err);
  } catch (closeErr) {
    log.error({ err: closeErr, taskId }, '[WorkflowCLIExecutor] Self-check fail-closed crashed');
  }
}

/**
 * Run post-execution housekeeping: clean up stray root-level workflow files,
 * flip the AgentExecution row from post_processing to completed for
 * investigation phases, emit the deferred timeline event, and auto-advance
 * the workflow to the next phase (implementer after research/plan, or
 * implementer after an in-run plan auto-approval).
 *
 * @param params - Post-processing inputs (task, transition, session, language, outcome, advance callback) / 後処理入力一式
 */
export async function runPostProcessing(params: {
  taskId: number;
  transition: RoleTransition;
  session: { id: number };
  language: 'ja' | 'en';
  effectiveSuccess: boolean;
  phaseStatus: WorkflowAdvanceResult['status'];
  isInvestigationPhase: boolean;
  advanceWorkflow: (taskId: number, language: 'ja' | 'en') => Promise<WorkflowAdvanceResult>;
  /** CI-repair publication; false stops before the verifier (default: the real one). */
  publishCiRepairFix?: (taskId: number) => Promise<boolean>;
  /** Self-check handoff; `stop` keeps the verifier from starting (default: the real one). */
  selfCheckHandoff?: (taskId: number) => Promise<'proceed' | 'stop'>;
  /** Stop used when the handoff crashed (default: self-check-block's fail-closed). */
  selfCheckFailClosed?: (taskId: number, err: unknown) => Promise<void>;
}): Promise<void> {
  const {
    taskId,
    transition,
    session,
    language,
    effectiveSuccess,
    phaseStatus,
    isInvestigationPhase,
    advanceWorkflow,
  } = params;

  try {
    await cleanupRootWorkflowFiles(taskId);
  } catch (cleanupError) {
    log.warn({ err: cleanupError }, '[WorkflowCLIExecutor] Cleanup warning');
  }

  // Flip the AgentExecution row from `post_processing` (set when codex
  // exited 0 in investigation mode) to `completed` now that the role's
  // output file has been validated and saved. Without this, downstream
  // jobs like the distillation worker skip the execution because they
  // refuse to act on a non-completed row, and the FE's "完了" badge
  // never lights up for planner / verifier phases.
  if (effectiveSuccess && isInvestigationPhase) {
    try {
      // NOTE: completedAt is NOT re-stamped here — saveExecutionResult already
      // recorded the actual CLI exit time. Re-stamping would fold the epilogue
      // (critic gate, artifact save) into the row's wall span (task #560).
      // Read the ids BEFORE the flip so the ledger knows which rows this call
      // owns — but never let that read stand between the phase and its
      // completion: a failure here must cost a ledger row, not the flip.
      let flipped: { id: number }[] = [];
      try {
        flipped = await prisma.agentExecution.findMany({
          where: { sessionId: session.id, status: 'post_processing' },
          select: { id: true },
        });
      } catch (lookupErr) {
        log.warn(
          { err: lookupErr, taskId, sessionId: session.id },
          '[WorkflowCLIExecutor] Could not enumerate post_processing rows — flip proceeds, ledger row skipped',
        );
      }
      await prisma.agentExecution.updateMany({
        where: { sessionId: session.id, status: 'post_processing' },
        data: { status: 'completed' },
      });
      log.info(
        { taskId, role: transition.role, outputFile: transition.outputFile },
        '[WorkflowCLIExecutor] AgentExecution flipped post_processing → completed',
      );

      // This is where an investigation phase actually reaches a terminal state.
      // saveExecutionResult saw `post_processing` and skipped the learning
      // ledger, so without recording here the research / plan / verify phases —
      // including the one that ASSESSES the complexity — never appear in it.
      // Keyed off the rows this call itself flipped, so a repeated postprocess
      // records nothing the second time.
      if (flipped.length > 0) {
        const { recordExecutionOutcome } =
          await import('../self-learning/workflow-learning-recorder');
        for (const row of flipped) {
          await recordExecutionOutcome(prisma as never, row.id, 'completed');
        }
      }
    } catch (flipErr) {
      log.warn(
        { err: flipErr, taskId, sessionId: session.id },
        '[WorkflowCLIExecutor] Failed to flip post_processing → completed',
      );
    }
    // Emit the deferred timeline event now that the artifact is on disk.
    try {
      const { appendEvent } = await import('../memory/timeline');
      const latestExec = await findCompletionEventExecution(session.id);
      if (latestExec) {
        await appendEvent({
          eventType: 'agent_execution_completed',
          actorType: 'agent',
          actorId: latestExec.agentConfig?.agentType ?? 'codex',
          payload: {
            executionId: latestExec.id,
            taskId,
            success: true,
            phase: transition.role,
          },
          correlationId: `execution_${latestExec.id}`,
        }).catch(() => {});
      }
    } catch {
      /* timeline emission is best-effort */
    }
    log.info(
      { taskId, role: transition.role, outputFile: transition.outputFile },
      `[WorkflowCLIExecutor] ${transition.role} phase completed`,
    );
    log.info(
      {
        taskId,
        fromRole: transition.role,
        nextWorkflowStatus: transition.nextStatus,
      },
      '[WorkflowCLIExecutor] Next phase queued',
    );
  }

  // NOTE: Task 1599 — in a CI-repair round the fix must be on the PR head BEFORE the
  // verifier starts, else it judges the stale failed head and bounces (1585). Placed
  // before the queue-owner return: the runner starts the verifier as soon as we return.
  // NOTE: Task 1583 — before the CI-repair publication: a held implementer must
  // neither publish its unfinished fix nor start the verifier. On `stop` the task
  // is back at the implementer entry (or awaiting a question) and the runner re-reads it.
  if (effectiveSuccess && transition.role === 'implementer') {
    const handoff = params.selfCheckHandoff ?? selfCheckHandoffDefault;
    // NOTE: Task 1583 F1 — a crash was `proceed`; it now fails closed and stops.
    const verdict = await handoff(taskId).catch(async (err: unknown) => {
      log.error({ err, taskId }, '[WorkflowCLIExecutor] Self-check handoff crashed');
      const close = params.selfCheckFailClosed ?? selfCheckFailClosedDefault;
      await close(taskId, err).catch(() => {});
      return 'stop' as const;
    });
    if (verdict === 'stop') return;
  }

  if (effectiveSuccess && transition.role === 'implementer') {
    const publish = params.publishCiRepairFix ?? publishCiRepairFixDefault;
    const mayAdvance = await publish(taskId).catch((err: unknown) => {
      log.error({ err, taskId }, '[WorkflowCLIExecutor] CI-repair publication crashed');
      return false;
    });
    if (!mayAdvance) return;
  }

  const canAutoAdvance =
    effectiveSuccess &&
    (transition.role === 'implementer' ||
      (phaseStatus === 'plan_approved' &&
        transition.role !== 'verifier' &&
        transition.role !== 'auto_verifier'));
  if (canAutoAdvance) {
    try {
      const queueOwner = await prisma.workflowQueueItem.findFirst({
        where: { taskId, status: 'running' },
        select: { id: true },
      });
      // WorkflowRunner already loops through phases for its acquired item.
      // A second timer competes for the execution lock and requeues that owner.
      if (queueOwner) return;
    } catch (error) {
      log.error({ err: error, taskId }, '[WorkflowCLIExecutor] Cannot determine next-phase owner');
      return;
    }
  }
  // Auto-start verification phase after implementer completes
  if (effectiveSuccess && transition.role === 'implementer') {
    log.info('[WorkflowCLIExecutor] Implementer done, auto-starting verifier...');
    // NOTE: 1s delay to ensure DB updates have committed before the next phase reads them.
    setTimeout(() => {
      advanceWorkflow(taskId, language).catch((error) => {
        log.error({ err: error }, '[WorkflowCLIExecutor] Failed to auto-advance to verifier');
      });
    }, 1000);
  } else if (
    effectiveSuccess &&
    phaseStatus === 'plan_approved' &&
    transition.role !== 'implementer' &&
    transition.role !== 'verifier' &&
    transition.role !== 'auto_verifier'
  ) {
    // The plan was created AND auto-approved during THIS run — typically because
    // the agent did research+plan in a single pass. The auto-advance that would
    // normally start the implementer fires when plan.md is saved, but at that
    // moment this very execution was still running, so it was blocked. Nothing
    // retried after it finished, leaving the workflow stalled at plan_approved
    // with no implementer execution and no further logs. Start the implementer
    // here now that this phase has actually completed.
    log.info(
      { taskId, role: transition.role },
      '[WorkflowCLIExecutor] Plan approved within this run — auto-starting implementer...',
    );
    setTimeout(() => {
      advanceWorkflow(taskId, language).catch((error) => {
        log.error({ err: error }, '[WorkflowCLIExecutor] Failed to auto-advance to implementer');
      });
    }, 1000);
  }
}
