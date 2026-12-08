/**
 * plan-pause-check
 *
 * Whether a run that produced no code change stopped for a legitimate reason,
 * so it is not reported as "planned but did not implement". Moved out of
 * agent-core.ts (file-size limit); not responsible for reading the git diff of
 * the run itself (git-diff-checker.ts).
 */
import { prisma } from '../../../config/database';

/**
 * Judge a run that changed no code.
 *
 * @param taskId - Task the run belongs to / タスクID
 * @returns True when the missing code change is expected / 変更が無くて正しいとき true
 */
export async function isLegitimateNoCodePause(taskId: number | undefined): Promise<boolean> {
  if (!taskId) return false;
  try {
    const t = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    // A plan saved via the workflow API flips workflowStatus to plan_created;
    // treat that as "awaiting approval" rather than a do-nothing failure.
    if (
      t?.workflowStatus === 'plan_created' ||
      t?.workflowStatus === 'plan_approved' ||
      // A research phase saved research.md and produced no code on purpose —
      // a valid pause, not a "planned but didn't implement" failure. The
      // workflow auto-advances to the next phase (lightweight: implement;
      // standard: plan). Without this a lightweight research run failed with
      // "Agent output a plan but no actual code changes were made".
      t?.workflowStatus === 'research_done'
    ) {
      return true;
    }
    // A plan that was split into subtasks delegates all implementation
    // to those subtasks, so the parent's own run legitimately produces
    // no code — and by then it has already auto-advanced to in_progress.
    // Without this, a split parent was reported as a "no code changes"
    // failure even though splitting was the correct outcome.
    const subtaskCount = await prisma.task.count({ where: { parentId: taskId } });
    return subtaskCount > 0;
  } catch {
    return false;
  }
}
