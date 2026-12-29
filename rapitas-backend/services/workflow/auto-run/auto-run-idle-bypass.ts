/**
 * auto-run-idle-bypass
 *
 * What returns an idle theme to work: the human-origin-todo counter and the
 * severity-bypass promotion. Split out of auto-run-idle-timer.ts (file-size
 * limit), which forwards both. Not responsible for the timer itself.
 */
import { prisma } from '../../../config/database';
import { listConcerns } from '../../memory/concern-backlog-service';
import { retireNoChangeDuplicates } from '../../memory/concern-no-change';
import { countOutstandingAutoCreated, resolveLimit } from './backlog-promoter-eligibility';
import { promoteConcern } from './backlog-promoter-execute';
import { eligibleTopLevelTodoWhere } from './auto-run-eligibility';
import { IDLE_BYPASS_CONCERN_SEVERITIES } from './auto-run-idle-timer';

/**
 * Count top-level todo tasks a HUMAN filed (not backlog-promoted) — the
 * "new work appeared" signal that returns an idle-but-counting-down theme to
 * normal operation without waiting for the timer to expire. "runnable" here
 * is defined by eligibleTopLevelTodoWhere and MUST stay aligned with
 * selectNextTask's exclusions (task 884) — otherwise a workflowDisabled or
 * awaiting_question task can trigger an immediate resume that selectNextTask
 * then refuses, bouncing the theme straight back to idle.
 *
 * @param themeId - Theme to count for. / 対象テーマID
 * @returns Number of human-origin todo tasks. / 人間起票のtodoタスク数
 */
export async function countHumanOriginTodo(themeId: number): Promise<number> {
  return prisma.task
    .count({ where: eligibleTopLevelTodoWhere(themeId, { autoCreatedFromBacklog: false }) })
    .catch(() => 0);
}

/**
 * Attempt an immediate single-concern promotion when a high/urgent concern is
 * open: for a theme whose idle timer is counting down (design point 3), and —
 * since #952 — for one the timer has already stopped, which a promoted concern
 * re-arms (a USER stop is never passed here). Respects the same
 * outstanding-created cap as ordinary promotion; returns false without
 * promoting when the cap is full or nothing bypass-eligible is open.
 *
 * @param themeId - Theme to check/promote for. / 対象テーマID
 * @returns true when a concern was promoted. / 起票できたら true
 */
export async function attemptCriticalConcernBypass(themeId: number): Promise<boolean> {
  const limit = await resolveLimit();
  if (limit <= 0) return false;
  const outstanding = await countOutstandingAutoCreated(themeId);
  if (outstanding >= limit) return false;
  // Only a few concerns per severity are read below, so duplicates must be gone first.
  await retireNoChangeDuplicates(prisma, themeId);

  for (const severity of IDLE_BYPASS_CONCERN_SEVERITIES) {
    const { concerns } = await listConcerns({
      status: 'open',
      themeId,
      severity: severity as never,
      // A refused one (e.g. a CI red that already has its task) must not use up the attempt.
      limit: 10,
    }).catch(() => ({ concerns: [] as Array<{ id: number; severity: string; title?: string }> }));
    for (const concern of concerns) {
      if (await promoteConcern(themeId, concern)) return true;
    }
  }
  return false;
}
