/**
 * A committed replan — or a human/operator plan-revision request — invalidates
 * output from phases that began before it.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { REQUIREMENT_REPLAN_CAUSE } from './requirement-replan-commit';
import { NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE } from './no-change-shortcut/state';

/**
 * Transition cause recorded by POST /workflow/tasks/:id/revise-plan
 * (plan-revision-persistence.ts). Observed 2026-09-13 (task 901): a revision
 * rolled the task to research_done, but an implementer that had started
 * earlier finished afterwards and the epilogue's forward-only advance moved
 * the task straight to in_progress — the planner never ran on the revised
 * instruction, and the next verify was judged against the plan the revision
 * had just withdrawn.
 */
const PLAN_REVISION_CAUSE = 'plan_revision_requested';

/**
 * Transition cause of the rollback the first-plan size check makes before it
 * splits a task (task-fit/task-fit-plan-split.ts, #1615): the plan written by a
 * phase that began earlier is the one withdrawn, so its harvest must not save
 * it again. Kept local, not exported: two tests mock this module whole.
 */
const PLAN_SPLIT_ROLLBACK_CAUSE = 'task_fit_plan_split_rollback';

/** A plan sent back for a too-broad file declaration (plan-breadth, task 1679). */
const PLAN_BREADTH_FAILED_CAUSE = 'plan_breadth_failed';

const SUPERSEDING_CAUSES = [
  REQUIREMENT_REPLAN_CAUSE,
  PLAN_REVISION_CAUSE,
  PLAN_SPLIT_ROLLBACK_CAUSE,
  PLAN_BREADTH_FAILED_CAUSE,
  // Task 2023: a withdrawn shortcut discards the verifier run that was in it.
  NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE,
];

export async function requirementReplannedSince(
  db: PrismaClient,
  taskId: number,
  phaseStartedAt: Date,
): Promise<boolean> {
  // Do not swallow DB errors: an unavailable audit cannot authorize stale completion.
  return (
    (await db.workflowTransition.findFirst({
      where: {
        taskId,
        cause: { in: SUPERSEDING_CAUSES },
        createdAt: { gte: phaseStartedAt },
      },
      select: { id: true },
    })) !== null
  );
}
