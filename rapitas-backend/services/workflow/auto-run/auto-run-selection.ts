/**
 * auto-run-selection
 *
 * Pure helper functions for the theme auto-run scheduler.
 * Selects the next eligible task for a given theme without side effects,
 * making the logic unit-testable without a live DB connection.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { resolveAutoRunMaxConcurrency } from './auto-run-concurrency';
import type { ParallelFilter } from './parallel/parallel-types';
import { priorityRank, valueBandScore } from './auto-run-selection-rank';
import { putSupervisorPicksFirst } from './supervisor-pick';
import { pickSelectableCandidate } from './auto-run-selection-pick';
import { fetchSelectionCandidates } from './tick/candidate-query';
import {
  clearWait,
  noteCandidatesSeen,
  promoteAged,
  recordAgedOutcome,
} from './auto-run-wait-aging';

/** Minimum fields from Task used in selection logic. */
export interface SelectableTask {
  id: number;
  status: string;
  workflowStatus: string | null;
  priority: string;
  createdAt: Date;
  complexityScore?: number | null;
}

// Types live in auto-run-selection-types.ts / parallel/parallel-types.ts so this file stays under
// the size limit; re-exported so importers and mock.module mirrors stay unchanged.
export type {
  NoTaskReason,
  SelectionResult,
  ScopeOverlapContext,
} from './auto-run-selection-types';
export type { ParallelRejection, ParallelVerdict, ParallelFilter } from './parallel/parallel-types';
import type { SelectionResult, ScopeOverlapContext } from './auto-run-selection-types';

/**
 * Env-only startup value of the global limit. NOTE: kept for backward
 * compatibility (importers and mock.module mirrors) — the gate itself uses
 * resolveAutoRunMaxConcurrency, which also reads the UserSettings value.
 */
export const AUTO_RUN_GLOBAL_MAX_CONCURRENCY = Math.max(
  1,
  parseInt(process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY ?? '1', 10) || 1,
);
export const POLL_INTERVAL_MS = 12_000; // 12 s
export const COOLDOWN_MS = 3_000; // 3 s between task transitions
/**
 * Theme-level hang backstop: if a task stays the "current" task longer than
 * this, the scheduler force-stops it and skips ahead. Guards against a wedged
 * run burning tokens indefinitely (beyond WorkflowRunner's per-phase timeout).
 */
export const MAX_TASK_WALL_MS = Math.max(
  60_000,
  parseInt(process.env.AUTO_RUN_MAX_TASK_WALL_MS ?? '2700000', 10) || 2_700_000, // 45 min
);

// NOTE: moved out for the file-size limit; re-exported so importers and mock.module mirrors of this
// module stay unchanged.
export { priorityRank, valueBandScore, recentThemeSuccessRate } from './auto-run-selection-rank';
export { overlappingFiles, hasScopeOverlap } from './auto-run-scope-overlap';
export { getGlobalAutoRunActiveCount } from './auto-run-global-active-count';

/**
 * Return all active auto-run queue items (queued/running/waiting_approval) for a specific theme.
 *
 * @param prisma - Prisma client instance
 * @param themeId - Theme ID / テーマID
 * @returns array of active queue item records / アクティブなキューアイテムの配列
 */
export async function getThemeActiveQueueItems(
  prisma: PrismaClient,
  themeId: number,
): Promise<Array<{ id: number; taskId: number; status: string }>> {
  return prisma.workflowQueueItem.findMany({
    where: {
      themeId,
      status: { in: ['queued', 'running', 'waiting_approval'] },
    },
    select: { id: true, taskId: true, status: true },
  });
}

/**
 * Determine whether a task should be skipped (was blocked by a previous failure).
 * A task is blocked when its status was explicitly set to 'blocked' by the scheduler.
 *
 * @param taskStatus - Task status string / タスクステータス
 * @returns true if the task should be skipped / スキップすべきならtrue
 */
export function isTaskBlocked(taskStatus: string): boolean {
  return taskStatus === 'blocked';
}

// NOTE: moved to auto-run-liveness.ts (task 1552, file-size limit); re-exported
// here so importers and mock.module mirrors of this module stay unchanged.
export {
  isAwaitingUserAnswer,
  HANG_BACKSTOP_HEARTBEAT_MS,
  resolveLastProgressAt,
  hasLiveExecution,
} from './auto-run-liveness';

/**
 * Select the next task to execute for a given theme.
 *
 * Eligibility criteria:
 *  - status is 'todo' or 'in-progress' (not done/cancelled/archived/blocked/failed)
 *  - workflowStatus is not 'completed' or 'verify_done' (already finished)
 *  - not the currently-running task (avoid re-enqueuing)
 *
 * @param prisma - Prisma client instance
 * @param themeId - Theme whose tasks to search / 検索対象テーマ
 * @param order - 'priority' or 'created' ordering / 優先度順か作成日順
 * @param skipTaskIds - task IDs to skip (e.g. currently running) / スキップするタスクIDセット
 * @param globalActiveCount - current global auto-run active items count / グローバルアクティブ数
 * @param themeSuccessRate - Recent theme success rate for the learnable-band tiebreak (null = legacy ordering). / 直近成功率
 * @param scopeOverlap - Open-PR file context for overlap deferral; omitted = legacy behavior (task 573 B). / スコープ重複コンテキスト
 * @param parallelFilter - Parallel-safety filter; omitted = legacy behavior (task 1552). / 並列安全フィルタ
 * @param options - `readOnly` judges without writing marks, waits or records (task 2098). / 読み取り専用の指定
 * @returns SelectionResult with taskId or reason why none was found / 選択結果
 */
export async function selectNextTask(
  prisma: PrismaClient,
  themeId: number,
  order: 'priority' | 'created',
  skipTaskIds: number[],
  globalActiveCount: number,
  themeSuccessRate: number | null = null,
  scopeOverlap?: ScopeOverlapContext,
  parallelFilter?: ParallelFilter,
  options: { readOnly?: boolean } = {},
): Promise<SelectionResult> {
  const { limit } = await resolveAutoRunMaxConcurrency(prisma);
  if (globalActiveCount >= limit) {
    return { found: false, reason: 'concurrency_limit' };
  }

  // The global off-switch disables phase progression for EVERY task, so the
  // per-task column below cannot catch it. Reported as its own reason rather
  // than as 'all_done': that path refills the backlog, which would file tasks
  // that are equally unable to run and quietly consume the promotion cap.
  //
  // Read through the INJECTED client, not the module-level one — this module is
  // called with a client by design, and reaching past it made the unit tests
  // open a real database connection (98s for one file).
  const globalSwitch = await prisma.userSettings
    .findFirst({ select: { workflowDisabledGlobally: true } })
    .catch(() => null);
  if (globalSwitch?.workflowDisabledGlobally) {
    return { found: false, reason: 'workflow_disabled_globally' };
  }

  const candidates = await fetchSelectionCandidates(prisma, themeId, skipTaskIds);

  // Filter out explicitly blocked tasks
  const eligible = candidates.filter((t) => !isTaskBlocked(t.status));

  if (eligible.length === 0) {
    // Blocked tasks are invisible to the candidate query above, so an extra
    // count is the ONLY way to tell "nothing left" from "work exists but every
    // task is wedged" (task 615). Fail-open to all_done on any error so the
    // new query can never break selection.
    let blockedCount = 0;
    try {
      blockedCount = await prisma.task.count({
        where: { themeId, status: 'blocked', parentId: null },
      });
    } catch {
      blockedCount = 0;
    }
    return { found: false, reason: blockedCount > 0 ? 'all_blocked' : 'all_done' };
  }

  // Priority desc, ties by learnable-band value score (R6), then oldest first.
  // Done in JS: the stored priority is a string and can't be SQL-ordered.
  if (order === 'priority') {
    eligible.sort((a, b) => {
      const pr = priorityRank(a.priority) - priorityRank(b.priority);
      if (pr !== 0) return pr;
      const band =
        valueBandScore(b.complexityScore, themeSuccessRate) -
        valueBandScore(a.complexityScore, themeSuccessRate);
      if (band !== 0) return band;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });
  }
  // order === 'created' keeps the DB createdAt-asc order as-is.

  // Task 1820: urgent/high candidates waiting past the threshold are evaluated first, ahead of a
  // task returning from a park. Both head and companion selection pass through here.
  if (!options.readOnly) noteCandidatesSeen(themeId, eligible);
  const aged = promoteAged(themeId, eligible);
  const agedIds = aged.agedIds;
  // The supervisor's pick outranks priority and aging; the filters below still apply.
  const ordered = putSupervisorPicksFirst(aged.ordered);

  // Task 1600: a parked candidate that still waits is refused before the filter and the
  // open-PR deferral (task 573 B) pick one; a chosen one whose wait ended is claimed.
  const result = await pickSelectableCandidate(prisma, themeId, ordered, {
    parallelFilter,
    scopeOverlap,
    agedIds,
    readOnly: options.readOnly,
  });
  if (options.readOnly) return result;
  if (agedIds.length > 0) {
    recordAgedOutcome(themeId, agedIds, result.found ? result.taskId : null, result.rejected);
  }
  if (result.found) clearWait(themeId, result.taskId);
  return result;
}

/**
 * Determine if the currently-enqueued task for a theme is waiting for plan approval.
 * Returns true when the queue item status is 'waiting_approval'.
 *
 * @param queueItems - active queue items for the theme / テーマのアクティブキューアイテム
 * @returns true if ANY item is waiting_approval / waiting_approvalのアイテムがあればtrue
 */
export function hasItemAwaitingApproval(queueItems: Array<{ status: string }>): boolean {
  return queueItems.some((i) => i.status === 'waiting_approval');
}
