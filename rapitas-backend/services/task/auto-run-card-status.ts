/**
 * Auto-run card status attachment
 *
 * Batches the "is auto-run on this task right now, or is it waiting its
 * turn" lookup for task-list responses, the same pattern blocked-cause.ts
 * uses for `blockedCause`: one extra query for the whole list instead of a
 * per-card round trip. Read-only; never mutates the database.
 *
 * Eligibility mirrors auto-run-eligibility.ts's eligibleTopLevelTodoWhere and
 * theme-auto-run.ts's start/pause/stop gate (`isDevelopment && working
 * Directory`) — MUST stay in sync with both; a task-list "waiting" badge that
 * disagrees with what auto-run would actually pick is worse than no badge.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { resolveAutoRunMaxConcurrency } from '../workflow/auto-run/auto-run-concurrency';
import { parseCompanions } from '../workflow/auto-run/parallel/companion-json';
import { AWAITING_REQUIRED_MERGE_CAUSE, isCiWaitTask } from '../workflow/awaiting-ci';
import { NOT_CI_WAIT_SKIPPED } from '../workflow/record-only-causes';
import { attachCiRepairHold, type CiRepairHold } from './ci-repair-hold-status';
import { attachApprovalWaitStatus } from './approval-wait-status';
import { loadNextUpWaits, type NextUpWaitReason } from './next-up-wait-reason';
import { attachPublicationStage } from './publication-stage-status';
import { attachMergeHeldStatus } from './merge-wait-reason-status';
import type { CardStage } from '../workflow/verify-stage/card-stage';

/** Minimal shape this module needs from a task-list row. */
export interface TaskLikeForAutoRunCardStatus {
  id: number;
  themeId: number | null;
  parentId: number | null;
  status: string;
  workflowStatus?: string | null;
  workflowDisabled?: boolean | null;
  autoRunExcluded?: boolean | null;
  theme?: { isDevelopment?: boolean | null; workingDirectory?: string | null } | null;
  /** True when this exact task is the theme's current auto-run pick. */
  autoRunCurrent?: boolean;
  /** True when eligible and waiting for auto-run to reach it. */
  autoRunQueued?: boolean;
  /**
   * True when this task is the current pick but other tasks' agents fill every
   * global slot, so it cannot start until one of them finishes.
   */
  autoRunWaitingForSlot?: boolean;
  /**
   * True while the task is parked for CI / its required merge (task 1570); the
   * other three flags are then false.
   */
  autoRunAwaitingCi?: boolean;
  /** True while auto-run being off holds the merge (task 2074). */
  autoRunMergeHeld?: boolean;
  /** Set while parked for a CI repair (task 1554); the three pick flags are then false. */
  autoRunCiRepairHold?: CiRepairHold | null;
  /** Why a picked task has not started; an approval wait is set even without a slot. */
  autoRunWaitReason?: NextUpWaitReason | null;
  /** The post-verify step running right now, or null. */
  publicationStage?: CardStage | null;
  subtasks?: TaskLikeForAutoRunCardStatus[];
  [key: string]: unknown;
}

/**
 * Whether a task looks like something selectNextTask would pick: a top-level
 * (no parent) todo that isn't opted out and isn't parked on an unanswered
 * question. Mirrors auto-run-eligibility.ts's eligibleTopLevelTodoWhere.
 *
 * @param task - Task-list row. / タスク一覧行
 * @returns true when the task is a plausible auto-run candidate. / 対象候補なら true
 */
function looksAutoRunEligible(task: TaskLikeForAutoRunCardStatus): boolean {
  return (
    task.status === 'todo' &&
    task.parentId == null &&
    task.workflowDisabled !== true &&
    task.autoRunExcluded !== true &&
    (task.workflowStatus == null || task.workflowStatus !== 'awaiting_question')
  );
}

/**
 * Whether the theme itself is capable of auto-run at all. Mirrors
 * theme-auto-run.ts's `!theme.isDevelopment || !theme.workingDirectory` gate.
 *
 * @param theme - Task.theme, if loaded. / タスクのテーマ
 * @returns true when the theme supports auto-run. / 自動実行対応テーマなら true
 */
function themeSupportsAutoRun(theme: TaskLikeForAutoRunCardStatus['theme']): boolean {
  return !!theme?.isDevelopment && !!theme.workingDirectory;
}

/**
 * Whether a task's own status can never again match "selected but not yet
 * started" or "waiting its turn" — a real, unavoidable race, not just a
 * caching artifact: the scheduler writes `Task.status = 'done'` immediately
 * on completion but only moves `ThemeAutoRun.currentTaskId` to the next task
 * on its own poll tick (up to POLL_INTERVAL_MS + COOLDOWN_MS later), so a
 * request landing in that window would otherwise see a truthful-but-stale
 * `currentTaskId === task.id`. Once the task is terminal its `updatedAt`
 * never changes again, so the frontend's `since`-filtered incremental fetch
 * (task-cache-store.ts) would never re-deliver a correction — the stale
 * "次に着手" badge sticks until a full page reload.
 *
 * @param status - Task.status. / タスクのステータス
 * @returns true when the task can no longer be "next up" or "queued". / 次に着手/順番待ちになり得ない場合true
 */
function isTerminalTaskStatus(status: string): boolean {
  return status === 'done' || status === 'cancelled';
}

/** Collects every distinct themeId in the list, including nested subtasks. */
function collectThemeIds(tasks: TaskLikeForAutoRunCardStatus[]): number[] {
  const ids: number[] = [];
  for (const task of tasks) {
    if (task.themeId != null) ids.push(task.themeId);
    if (task.subtasks?.length) ids.push(...collectThemeIds(task.subtasks));
  }
  return ids;
}

/**
 * Task ids whose current pick is blocked only because other tasks' agents fill
 * every global slot. Empty on any lookup failure, so the card falls back to
 * 次に着手 rather than claiming a wait it cannot prove.
 *
 * NOTE: 2026-11-25 the current pick showed 次に着手 for 30〜65 minutes while
 * another task held the only slot (autoRunMaxConcurrency=1); it looked stuck.
 */
async function currentPicksWaitingForSlot(
  prisma: PrismaClient,
  currentTaskIds: number[],
): Promise<Set<number>> {
  if (currentTaskIds.length === 0) return new Set();
  try {
    const running = await prisma.workflowQueueItem.findMany({
      where: { status: { in: ['running', 'waiting_approval'] }, themeId: { not: null } },
      select: { taskId: true },
    });
    const { limit } = await resolveAutoRunMaxConcurrency(prisma);
    const holders = new Set(running.map((r) => r.taskId));
    const waiting = new Set<number>();
    for (const id of currentTaskIds) {
      if (holders.has(id)) continue;
      if (holders.size >= limit) waiting.add(id);
    }
    return waiting;
  } catch {
    return new Set();
  }
}

/** CI 待ち候補を再帰収集する。子の theme 未取得時は DB 読み取りで能力を確認する。 */
function collectCiWaitCandidates(tasks: TaskLikeForAutoRunCardStatus[]): number[] {
  return tasks.flatMap((task) => [
    ...((task.theme === undefined || themeSupportsAutoRun(task.theme)) && isCiWaitTask(task)
      ? [task.id]
      : []),
    ...collectCiWaitCandidates(task.subtasks ?? []),
  ]);
}

/**
 * Candidates that really wait for CI: no halt, and the LATEST transition is the
 * required-merge hold (same rule as readTaskAwaitingCi, on the injected client).
 * Empty on any read failure — a wait that cannot be proven is not claimed.
 */
async function tasksAwaitingCi(prisma: PrismaClient, candidates: number[]): Promise<Set<number>> {
  if (candidates.length === 0) return new Set();
  try {
    const parked = await prisma.task.findMany({
      where: {
        id: { in: candidates },
        status: 'in-progress',
        workflowStatus: 'verify_done',
        haltReason: null,
      },
      select: { id: true, theme: { select: { isDevelopment: true, workingDirectory: true } } },
    });
    const waiting = new Set<number>();
    for (const { id, theme } of parked) {
      if (!themeSupportsAutoRun(theme)) continue;
      // NOTE: the watcher's own re-run / inherited-failure records came after the
      // hold and hid it, so CI-waiting tasks showed no 「CI 待ち」 (2026-12-06).
      const last = await prisma.workflowTransition.findFirst({
        where: { taskId: id, ...NOT_CI_WAIT_SKIPPED },
        orderBy: { createdAt: 'desc' },
        select: { cause: true },
      });
      if (last?.cause === AWAITING_REQUIRED_MERGE_CAUSE) waiting.add(id);
    }
    return waiting;
  } catch {
    return new Set();
  }
}

/** Head + companion task ids of one ThemeAutoRun row (task 1552). */
function runningTaskIds(row: {
  currentTaskId: number | null;
  companionTasksJson?: unknown;
}): number[] {
  const ids = parseCompanions(row.companionTasksJson).map((c) => c.taskId);
  return row.currentTaskId != null
    ? [row.currentTaskId, ...ids.filter((id) => id !== row.currentTaskId)]
    : ids;
}

/**
 * Attach `autoRunCurrent`/`autoRunQueued`/`autoRunAwaitingCi`/`autoRunCiRepairHold` to
 * every task, including nested subtasks. Mutates the given objects in place and also returns them
 * for convenient chaining.
 *
 * @param prisma - Prisma client. / Prismaクライアント
 * @param tasks - Task list to annotate. / 注釈対象のタスク一覧
 * @returns The same array, annotated in place. / 注釈済みの同一配列
 */
export async function attachAutoRunCardStatus<T extends TaskLikeForAutoRunCardStatus>(
  prisma: PrismaClient,
  tasks: T[],
): Promise<T[]> {
  // Before the theme gate: manual and paused-theme publications run too.
  await attachPublicationStage(prisma, tasks);
  const themeIds = [...new Set(collectThemeIds(tasks))];
  if (themeIds.length === 0) {
    await attachApprovalWaitStatus(prisma, tasks);
    return tasks;
  }

  // NOTE: no `select` — companionTasksJson (task 1552) is pending client regeneration.
  const autoRuns = (await prisma.themeAutoRun.findMany({
    where: { themeId: { in: themeIds }, enabled: true, status: 'running' },
  })) as unknown as Array<{
    themeId: number;
    currentTaskId: number | null;
    companionTasksJson?: unknown;
  }>;
  // Task 1552: a theme may run several tasks — the head and its companions are
  // all "current" (次に着手 / 順番待ちの判定は全件に当てる).
  const currentTaskIdsByTheme = new Map<number, Set<number>>(
    autoRuns.map((a) => [a.themeId, new Set(runningTaskIds(a))]),
  );
  const pickedTaskIds = autoRuns.flatMap((a) => runningTaskIds(a));
  const waitingForSlot = await currentPicksWaitingForSlot(prisma, pickedTaskIds);
  const { reasons: waitReasons, executing } = await loadNextUpWaits(prisma, pickedTaskIds);
  // Independent of the theme's run state: the wait continues while paused or idle.
  const awaitingCi = await tasksAwaitingCi(prisma, collectCiWaitCandidates(tasks));

  await attachCiRepairHold(prisma, tasks);

  const apply = (list: T[]) => {
    for (const task of list) {
      const isAutoRunningTheme = task.themeId != null && currentTaskIdsByTheme.has(task.themeId);
      if (
        isAutoRunningTheme &&
        themeSupportsAutoRun(task.theme) &&
        !isTerminalTaskStatus(task.status)
      ) {
        // NOTE: An executing pick is running, not next up; its card said 「次に着手・理由不明」
        // when the client missed the execution (1826, 2026-12-07).
        const current =
          (currentTaskIdsByTheme.get(task.themeId as number)?.has(task.id) ?? false) &&
          !executing.has(task.id);
        task.autoRunCurrent = current;
        task.autoRunQueued = !current && !executing.has(task.id) && looksAutoRunEligible(task);
        task.autoRunWaitingForSlot = current && waitingForSlot.has(task.id);
        task.autoRunWaitReason = current ? (waitReasons.get(task.id) ?? null) : null;
      } else {
        task.autoRunCurrent = false;
        task.autoRunQueued = false;
        task.autoRunWaitingForSlot = false;
        task.autoRunWaitReason = null;
      }
      // A task waiting for CI or a CI repair is neither next up nor queued.
      task.autoRunAwaitingCi = awaitingCi.has(task.id);
      if (task.autoRunAwaitingCi || task.autoRunCiRepairHold) {
        task.autoRunCurrent = false;
        task.autoRunQueued = false;
        task.autoRunWaitingForSlot = false;
        task.autoRunWaitReason = null;
      }
      // Publishing work is not waiting its turn.
      if (task.publicationStage) task.autoRunQueued = false;
      if (task.subtasks?.length) apply(task.subtasks as T[]);
    }
  };
  apply(tasks);
  // After apply: a parked approval wait holds no slot, so apply() cleared its reason.
  await attachApprovalWaitStatus(prisma, tasks);
  await attachMergeHeldStatus(prisma, tasks);

  return tasks;
}
