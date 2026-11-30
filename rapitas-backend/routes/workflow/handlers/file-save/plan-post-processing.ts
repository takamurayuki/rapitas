/**
 * FileSave Plan Post-Processing
 *
 * Post-save processing for plan.md: the size check after the first plan
 * (task-fit-plan-split.ts, #1615), subtask auto-splitting (feature-gated) and
 * plan auto-approval (with subtask enqueueing when split).
 * Not responsible for the critic gate or verify-phase processing.
 */

import { createLogger } from '../../../../config/logger';
import { prisma } from '../../../../config/database';
import type { WorkflowFileType } from '../../core/workflow-helpers';
import { readWorkflowFile } from '../../../../services/workflow/workflow-file-utils';
import { maybeAutoApprovePlan } from '../../../../services/workflow/plan-auto-approve';
// NOTE: Moved to the shared policy module so the planner instruction builders
// and this auto-split trigger read the SAME flag logic (task 545).
import { isSubtaskSplitEnabled } from '../../../../services/workflow/subtask-split-policy';
import { parsePlanFiles } from '../../../../services/agents/verification/scope-check';
import { recordTransition } from '../../../../services/workflow/transition-recorder';
import {
  findProtectedPlanPaths,
  selectDeclaredSchemaPaths,
} from '../../../../services/workflow/protected-plan-paths';
import {
  resolvePlanHumanHold,
  recordPlanHumanHold,
} from '../../../../services/workflow/plan-human-hold';
import {
  PLAN_MAX_CHANGED_FILES,
  PLAN_MAX_CHECKLIST_ITEMS,
  isPlanOversized,
  measurePlanSize,
} from '../../../../services/workflow/plan-size-policy';
import { reserveCritique } from '../../../../services/workflow/phase-critic/critic-inflight';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Result of the plan post-processing stage: possibly auto-approved newStatus,
 * the auto-approval flag, and the subtask-split result (null when not split).
 */
export interface PlanPostProcessingOutcome {
  newStatus?: string;
  autoApproved: boolean;
  splitResult: { subtasksCreated: number; subtaskIds: number[] } | null;
}

/** Enqueues the subtasks of a split plan; failures are logged, never thrown. */
async function enqueueSplitSubtasks(taskId: number): Promise<void> {
  try {
    const { AIOrchestra } = await import('../../../../services/workflow/ai-orchestra');
    await AIOrchestra.getInstance().enqueueSubtasksForExecution(taskId);
  } catch (enqErr) {
    log.error(
      { err: enqErr, taskId },
      '[Workflow] Failed to enqueue subtasks for execution after auto-approval',
    );
  }
}

/**
 * Runs subtask auto-splitting and plan auto-approval after a plan.md save.
 *
 * @param params - taskId / fileType / current newStatus / raw content / language / 入力一式
 * @returns The post-processing outcome (pass-through when not a plan_created save)
 */
export async function runPlanPostProcessing(params: {
  taskId: number;
  fileType: WorkflowFileType;
  newStatus: string | undefined;
  content: string;
  fileLanguage: 'ja' | 'en';
}): Promise<PlanPostProcessingOutcome> {
  const { taskId, fileType, content, fileLanguage } = params;
  let newStatus = params.newStatus;

  // The size check after the first plan (#1615) runs before anything can
  // approve this plan. The critique reservation is taken again before the
  // first await: the save handler released its own one synchronously just
  // before calling here, and the runner must not approve in between.
  if (fileType === 'plan' && newStatus === 'plan_created') {
    const releaseCheck = reserveCritique(taskId);
    try {
      const { settleFirstPlanFit } =
        await import('../../../../services/workflow/task-fit/task-fit-plan-split');
      const fit = await settleFirstPlanFit({
        taskId,
        planContent: content,
        language: fileLanguage,
      });
      // Withdrawn and split: the planner runs again; the old plan is never approved.
      if (fit.rolledBack)
        return { newStatus: 'research_done', autoApproved: false, splitResult: null };
      // Asked whether to split (#1632): the plan waits for the answer, and a
      // stale override must not carry over to whatever plan comes next.
      if (fit.asked) {
        await prisma.task.update({
          where: { id: taskId },
          data: { forbiddenChangeOverride: false },
        });
        return { newStatus: 'awaiting_question', autoApproved: false, splitResult: null };
      }
    } catch (fitErr) {
      log.warn({ err: fitErr }, `[Workflow] First-plan size check failed for task ${taskId}`);
    } finally {
      // Released before maybeAutoApprovePlan, which treats a reservation as a pending critique.
      releaseCheck();
    }
  }

  // Auto-split into subtasks when plan.md is saved and task is large enough.
  // Gated OFF by default — see isSubtaskSplitEnabled for why.
  let splitResult: { subtasksCreated: number; subtaskIds: number[] } | null = null;
  if (fileType === 'plan' && newStatus === 'plan_created' && isSubtaskSplitEnabled()) {
    try {
      const { analyzePlanForSplitting, createSubtasksFromPlan } =
        await import('../../../../services/workflow/subtask-splitter');
      const analysis = analyzePlanForSplitting(content);
      if (analysis.shouldSplit) {
        log.info(`[Workflow] Task ${taskId} plan triggers split: ${analysis.reason}`);
        // Load research.md for context inheritance
        const researchContent =
          (await readWorkflowFile(taskId, 'research').catch(() => null)) ?? undefined;

        const result = await createSubtasksFromPlan(taskId, analysis, researchContent, content);
        if (result.success) {
          splitResult = {
            subtasksCreated: result.subtasksCreated,
            subtaskIds: result.subtaskIds,
          };
          log.info(`[Workflow] Created ${result.subtasksCreated} subtasks for task ${taskId}`);
        }
      }
    } catch (splitErr) {
      log.error({ err: splitErr }, `[Workflow] Subtask splitting failed for task ${taskId}`);
    }
  }

  // Auto-approve when saving plan.md if autoApprovePlan is enabled.
  // Delegates to the shared helper so the orchestrator-driven save
  // path (workflow-cli-executor) and this HTTP path stay in sync.
  // EXCEPTION (task 1059): a plan declaring a Prisma schema change is never
  // eligible for auto-approval — only a human `approve-plan` call with
  // overrideForbiddenChange:true can advance it (see workflow-handlers-plan.ts).
  // A stale override from a prior plan revision is reset here so it never
  // silently carries over to a differently-scoped schema change.
  let autoApproved = false;
  if (fileType === 'plan' && newStatus === 'plan_created') {
    // Warn-only (never bounces): oversized plans are recorded under one cause so
    // the count can be aggregated later. Placed before the schema branch so it is
    // recorded regardless of the auto-approval outcome.
    try {
      const size = measurePlanSize(content);
      if (isPlanOversized(size)) {
        await recordTransition({
          taskId,
          fromStatus: 'plan_created',
          toStatus: 'plan_created',
          actor: 'system',
          cause: 'plan_oversized_warning',
          phase: 'plan',
          metadata: {
            ...size,
            maxChecklistItems: PLAN_MAX_CHECKLIST_ITEMS,
            maxChangedFiles: PLAN_MAX_CHANGED_FILES,
          },
        });
      }
    } catch (warnErr) {
      log.warn({ err: warnErr }, `[Workflow] Plan size warning failed for task ${taskId}`);
    }
    const declaredSchemaFiles = selectDeclaredSchemaPaths(content, parsePlanFiles);
    if (declaredSchemaFiles.length > 0) {
      await prisma.task.update({
        where: { id: taskId },
        data: { forbiddenChangeOverride: false },
      });
      await recordTransition({
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'plan_created',
        actor: 'system',
        cause: 'auto_approve_blocked_forbidden_change',
        phase: 'plan',
        metadata: { declaredSchemaFiles },
      });
      // A protected path beside the schema change must also be on record, and
      // the hold must be the newest cause (notification and stagnation exclusion).
      if (findProtectedPlanPaths(content).some((p) => !p.includes('prisma/schema'))) {
        const hold = await resolvePlanHumanHold(taskId);
        if (hold) await recordPlanHumanHold(taskId, hold);
      }
    } else {
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { forbiddenChangeOverride: true },
      });
      if (task?.forbiddenChangeOverride === true) {
        await prisma.task.update({
          where: { id: taskId },
          data: { forbiddenChangeOverride: false },
        });
      }

      // When the plan was split into subtasks the parent must NOT advance to
      // its own implementer phase — the subtasks do the work. Approve without
      // auto-advancing the parent, then enqueue the subtasks for sequential run.
      const enqueueSubtasks =
        splitResult && splitResult.subtaskIds.length > 0
          ? () => enqueueSplitSubtasks(taskId)
          : undefined;
      const approval = await maybeAutoApprovePlan(taskId, fileLanguage, {
        autoAdvance: !splitResult,
        onHeldApproval: enqueueSubtasks,
      });
      // The plan contradicted an operator decision and was turned into a question.
      if (approval.newStatus === 'awaiting_question') newStatus = approval.newStatus;
      // A grown plan was carved out and sent back to the planner (task 1622).
      if (approval.newStatus === 'research_done') newStatus = approval.newStatus;
      if (approval.autoApproved) {
        newStatus = 'plan_approved';
        autoApproved = true;
        await enqueueSubtasks?.();
      }
    }
  }

  return { newStatus, autoApproved, splitResult };
}
