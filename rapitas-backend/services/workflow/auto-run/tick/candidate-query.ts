/**
 * candidate-query
 *
 * The candidate read of selectNextTask: a theme's top-level tasks that the
 * runner would accept. Moved out of auto-run-selection.ts (file-size limit,
 * task 1673) and timed as the `candidate_fetch` stage. Not responsible for
 * ordering or judging candidates.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma-postgres';
import { UNMET_DEPENDENCIES_EXCLUDED } from '../../../task/task-dependencies';
import { timeStage } from './tick-stage-timer';

/** One candidate row as selection uses it. */
export interface SelectionCandidate {
  id: number;
  status: string;
  workflowStatus: string | null;
  priority: string;
  createdAt: Date;
  complexityScore: number | null;
  /** Stored labels (JSON string array); carries the supervisor pick. */
  labels?: string | null;
  /** Tells a lightweight research_done (implementation) from a standard one. */
  workflowMode?: string | null;
}

/**
 * Read the selection candidates of a theme (at most 100, oldest first).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param skipTaskIds - Ids never selected this time / 除外するタスクID
 * @returns Candidate rows / 候補
 */
export async function fetchSelectionCandidates(
  prisma: PrismaClient,
  themeId: number,
  skipTaskIds: number[],
): Promise<SelectionCandidate[]> {
  return timeStage('candidate_fetch', () =>
    prisma.task.findMany({
      where: {
        themeId,
        status: { in: ['todo', 'in-progress'] },
        // A 'todo' task is explicitly pending (incl. one reset to re-run a prior
        // run) — it MUST stay eligible regardless of a stale terminal
        // workflowStatus. The finished-state exclusion applies only to
        // 'in-progress' rows, to avoid re-picking one that is mid-finalization.
        // (A genuinely-done task has status 'done' and is already excluded above.)
        // Without the `status:'todo'` clause, a todo+verify_done task (status reset
        // for re-run, or a verify that didn't complete) was silently skipped and
        // the theme went idle with pending tasks still present.
        AND: [
          {
            OR: [
              { status: 'todo' },
              { workflowStatus: null },
              { workflowStatus: { notIn: ['completed', 'verify_done'] } },
            ],
          },
          {
            // A task parked on a question cannot progress until a human answers,
            // and the orchestrator refuses to dispatch it. Selection must agree
            // with the dispatcher: measured 2026-08-24, task 635 sat at
            // todo + awaiting_question, was selected, refused, cancelled and
            // re-selected — 106 queue items in 21 minutes. The `status:'todo'`
            // clause above deliberately ignores a stale workflowStatus, so
            // awaiting_question has to be excluded explicitly.
            //
            // The null branch is REQUIRED. `NOT { workflowStatus: 'x' }` compiles
            // to `NOT (workflowStatus = 'x')`, which is UNKNOWN — and therefore
            // false — for a NULL column. A freshly filed task has no
            // workflowStatus yet, so the bare NOT excluded every new task: with
            // 10 todo rows in theme 1, selection matched 0 and the theme spun
            // resumed→idle→resumed while its whole backlog sat there.
            OR: [{ workflowStatus: null }, { workflowStatus: { not: 'awaiting_question' } }],
          },
        ],
        // A workflow-disabled task cannot be advanced by the runner, which
        // refuses it with 「ワークフロー無効モードのため自動実行の対象外」. Selection
        // must agree with the dispatcher — exactly the lesson of the
        // awaiting_question clause above, and the same task taught it twice:
        // measured 2026-08-26, task 635 (workflowDisabled, priority high) was
        // selected, refused and released every ~20 seconds for ELEVEN HOURS.
        // Nothing else ran, and because the theme never reached 'all_done' the
        // backlog never refilled either — 121 open concerns sat untouched.
        workflowDisabled: false,
        // User-set opt-out from auto-run selection (Task.autoRunExcluded) — a
        // task card toggle for "keep this out of auto-run, but let it run
        // normally on demand." Independent of workflowDisabled.
        autoRunExcluded: false,
        // A task waiting for a prerequisite that is not done yet (開始条件,
        // #1559). The same fragment is in eligibleTopLevelTodoWhere, so the
        // idle side never resumes a theme for a task selection then refuses.
        ...(UNMET_DEPENDENCIES_EXCLUDED as unknown as Prisma.TaskWhereInput),
        id: skipTaskIds.length > 0 ? { notIn: skipTaskIds } : undefined,
        // Exclude subtasks — the theme scheduler drives top-level tasks only;
        // subtasks are handled by AIOrchestra.enqueueSubtasksForExecution().
        parentId: null,
      },
      // Stable createdAt order from the DB; priority is ranked in JS below.
      orderBy: [{ createdAt: 'asc' }],
      select: {
        id: true,
        status: true,
        workflowStatus: true,
        priority: true,
        createdAt: true,
        complexityScore: true,
        labels: true,
        workflowMode: true,
      },
      take: 100,
    }),
  );
}
