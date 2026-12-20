/**
 * companion-selection
 *
 * Builds the parallel-safety filter and selects a theme's 2nd+ task (task
 * 1552). A candidate is taken only when every running task of the theme — and
 * of the other themes on the same repository — passes judgePair against it.
 * Not responsible for advancing running tasks or releasing slots.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { logCycleEvent } from '../../../observability';
import { WorkflowQueueService } from '../../workflow-queue';
import {
  resolveAutoRunMaxConcurrency,
  resolveAutoRunMaxConcurrencyPerTheme,
} from '../auto-run-concurrency';
import { selectNextTask } from '../auto-run-selection';
import { getOpenAutoPrsForRepository } from '../open-pr-files-cache';
import { buildScopeOverlapContext, filterCiWaitOverlap } from '../auto-run-advance-scope';
import { loadRepositoryPeerActiveTasks } from './repository-peers';
import {
  activeTaskIds,
  addCompanion,
  loadThemeActiveSet,
  releaseThemeSlot,
  readThemeActiveSet,
} from './theme-active-set';
import type { ParallelRejection } from './parallel-types';
import {
  buildParallelFilter,
  logParallelRejections,
  type Opponent,
  type ParallelFilterDeps,
} from './parallel-filter';

import { countGlobalActiveSlots } from './global-active-slots';
import { findThemeToYieldTo } from './headless-theme-yield';
import { markPlanlessCompanion } from './recheck/recheck-companion-mark';
import type { PlanlessAdmission } from './parallel-filter';
import { timeStage, withTimedPlanReads } from '../tick/tick-stage-timer';
import { selectWithReuse } from '../selection-reuse';
import { logScopeDeferrals } from '../scope-deferral-log';
import { loadCompanionSkipTaskIds, selectExcludingStaleTerminal } from '../tick-reads';
import {
  checkThemeRepairBeforeSelection,
  reserveNormalSelection,
} from '../ci-wait/ci-repair-admission';
import { releaseCiRepairDependencyWaits } from '../ci-wait/ci-repair-dependency-release';

const log = createLogger('companion-selection');
const selectingThemes = new WeakMap<PrismaClient, Set<number>>();

// The filter lives in parallel-filter.ts (file-size limit); re-exported here.
export {
  buildParallelFilter,
  logParallelRejections,
  type Opponent,
  type ParallelFilterDeps,
} from './parallel-filter';

/** Collaborators for {@link selectCompanionTask}, injectable for tests. */
export interface CompanionSelectionDeps extends Partial<Omit<ParallelFilterDeps, 'onAdmit'>> {
  enqueue?: (item: { taskId: number; themeId: number; priority: number }) => Promise<unknown>;
  now?: () => number;
  /** Writes the re-check mark of a planless companion; throws on failure (task 1572). */
  writeRecheckMark?: (input: {
    taskId: number;
    themeId: number;
    workflowStatus: string | null;
  }) => Promise<void>;
}

/** Why no companion was added (or the task that was). */
export type CompanionSelectionResult =
  | { selected: number }
  | {
      selected: null;
      reason:
        | 'per_theme_limit'
        | 'empty'
        | 'theme_full'
        | 'concurrency_limit'
        | 'yield_headless_theme'
        | 'companion_write_failed'
        | 'enqueue_failed'
        | 'recheck_mark_failed'
        | string;
      rejected?: ParallelRejection[];
    };

/**
 * Select and enqueue one companion for a running theme that has a free
 * per-theme slot.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param order - Selection order / 選定順
 * @param deps - Test overrides / テスト用差し替え
 * @returns Selected task, or why none / 選定結果
 */
export async function selectCompanionTask(
  prisma: PrismaClient,
  themeId: number,
  order: 'priority' | 'created',
  deps: CompanionSelectionDeps = {},
): Promise<CompanionSelectionResult> {
  const selecting = selectingThemes.get(prisma) ?? new Set<number>();
  if (selecting.has(themeId)) return { selected: null, reason: 'selection_in_progress' };
  selectingThemes.set(prisma, selecting);
  selecting.add(themeId);
  try {
    // 待機印を消した直後の候補を、別の選定が未予約の通常候補として取得するのを防ぐ。
    return await selectCompanionTaskOnce(prisma, themeId, order, deps);
  } finally {
    selecting.delete(themeId);
  }
}

async function selectCompanionTaskOnce(
  prisma: PrismaClient,
  themeId: number,
  order: 'priority' | 'created',
  deps: CompanionSelectionDeps = {},
): Promise<CompanionSelectionResult> {
  // Task 1785: while a head runs, this is the only selection that sees a finished repair wait.
  await timeStage('repair_check', () => releaseCiRepairDependencyWaits(prisma, themeId));
  if (await timeStage('repair_check', () => checkThemeRepairBeforeSelection(prisma, themeId)))
    return { selected: null, reason: 'ci_repair' };
  const perTheme = await timeStage('slot_resource_gate', () =>
    resolveAutoRunMaxConcurrencyPerTheme(prisma),
  );
  if (perTheme.effective < 2) return { selected: null, reason: 'per_theme_limit' };
  const set = await loadThemeActiveSet(prisma, themeId);
  const ids = activeTaskIds(set);
  if (ids.length === 0) return { selected: null, reason: 'empty' };
  if (!set.readable || ids.length >= perTheme.effective) {
    return { selected: null, reason: 'theme_full' };
  }

  // Queue rows lag a head between phases, slot rows lag a just-enqueued item:
  // the larger of the two never under-counts.
  const globalActive = await timeStage('slot_resource_gate', () => countGlobalActiveSlots(prisma));
  const { limit } = await timeStage('slot_resource_gate', () =>
    resolveAutoRunMaxConcurrency(prisma),
  );
  if (globalActive >= limit) return { selected: null, reason: 'concurrency_limit' };
  // Task 2098: the last slot goes to a headless theme that could use it. Judged
  // before the candidate walk, which would claim this theme's parked marks.
  if (limit - globalActive === 1 && (await findThemeToYieldTo(prisma, themeId, globalActive))) {
    return { selected: null, reason: 'yield_headless_theme' };
  }

  const theme = await prisma.theme
    .findUnique({ where: { id: themeId }, select: { workingDirectory: true } })
    .catch(() => null);
  const peers = await loadRepositoryPeerActiveTasks(prisma, themeId);
  const opponents: Opponent[] = [
    ...ids.map((taskId) => ({ taskId, sameTheme: true })),
    ...peers
      .filter((p) => !ids.includes(p.taskId))
      .map((p) => ({ taskId: p.taskId, sameTheme: false })),
  ];

  const excluded = await loadCompanionSkipTaskIds(prisma, themeId);
  const skipIds = [...new Set([...ids, ...peers.map((p) => p.taskId), ...excluded])];

  const openPrs = await timeStage('pr_ci_read', () =>
    getOpenAutoPrsForRepository(prisma, themeId).catch(() => []),
  );
  const scopeOverlap = withTimedPlanReads(
    await timeStage('pr_ci_read', () =>
      buildScopeOverlapContext(prisma, themeId, openPrs).catch(() => null),
    ),
  );
  if (scopeOverlap === null || scopeOverlap?.ciWaitUnknown) {
    return { selected: null, reason: 'all_overlap_deferred' };
  }
  // Per-call verdicts of the candidates the filter admitted (task 1572, F1).
  const admissions = new Map<number, PlanlessAdmission>();
  const filter = buildParallelFilter(prisma, opponents, theme?.workingDirectory ?? null, {
    ...deps,
    onAdmit: (id, admission) => admissions.set(id, admission),
  });
  // Task 1673: while nothing the judgement reads has changed, the stored
  // refusal is returned instead of judging every candidate again.
  const result = await selectWithReuse(prisma, {
    input: {
      themeId,
      role: 'companion',
      order,
      skipIds,
      globalActive,
      successRate: null,
      opponents,
      cwd: theme?.workingDirectory ?? null,
      scope: scopeOverlap,
    },
    context: filter.reuseContext ?? null,
    // Task 1683: inside `run`, so a stored refusal never names a finished candidate.
    run: () =>
      selectExcludingStaleTerminal(prisma, themeId, skipIds, (excluded) =>
        selectNextTask(
          prisma,
          themeId,
          order,
          excluded,
          globalActive,
          null,
          scopeOverlap,
          filterCiWaitOverlap(scopeOverlap, filter),
        ),
      ),
  });
  logParallelRejections(themeId, result.rejected, 'companion');
  // NOTE: Only the head path recorded these, and while a head runs every selection is this
  // one — the stale PR #1785 kept 1781 from starting with no line naming either (2026-12-08).
  await logScopeDeferrals(
    themeId,
    result,
    scopeOverlap,
    openPrs.map((p) => p.prNumber),
    'companion',
  );
  if (!result.found) return { selected: null, reason: result.reason, rejected: result.rejected };

  const taskId = result.taskId;
  const now = (deps.now ?? Date.now)();
  // Task 1572: the mark goes BEFORE the slot, so no companion ever holds a slot
  // without the implementer re-check it was admitted on.
  if (!(await markPlanlessCompanion(prisma, themeId, taskId, admissions.get(taskId), deps))) {
    return { selected: null, reason: 'recheck_mark_failed' };
  }
  const reserved =
    typeof prisma.$transaction === 'function'
      ? await reserveNormalSelection(prisma, themeId, taskId, true)
      : await addCompanion(prisma, themeId, taskId, now, perTheme.effective);
  if (!reserved) {
    return { selected: null, reason: 'companion_write_failed' };
  }
  const enqueue = deps.enqueue ?? ((item) => WorkflowQueueService.getInstance().enqueue(item));
  try {
    await enqueue({ taskId, themeId, priority: 50 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('already in the queue')) {
      // Undo the slot: a companion with no queue item would hold it for nothing.
      await releaseThemeSlot(prisma, themeId, taskId, 'released');
      log.error({ err, themeId, taskId }, 'companion enqueue failed — slot released');
      return { selected: null, reason: 'enqueue_failed' };
    }
  }
  // 投入と停止が競合したら、停止処理より遅れて作られたキューも取り消す。
  const latest = await prisma.themeAutoRun.findFirst({ where: { themeId } });
  if (latest?.status !== 'running' || latest.enabled === false) {
    await prisma.workflowQueueItem.updateMany({
      where: { themeId, taskId, status: { in: ['queued', 'running', 'waiting_approval'] } },
      data: {
        status: 'cancelled',
        completedAt: new Date(),
        errorMessage: '同伴選定中に停止要求を受けた',
      },
    });
    const { stopTaskTreeAgents } = await import('../../../agents/stop-task-agents');
    const stopped = await stopTaskTreeAgents(taskId);
    const { settleStoppedTasks } = await import('../../../agents/settle-stopped-tasks');
    await settleStoppedTasks(prisma, stopped.executionIds);
    await releaseThemeSlot(prisma, themeId, taskId, 'released');
    log.info(
      { themeId, taskId, status: latest?.status },
      '停止要求により投入を取り消し、プロセスを停止した',
    );
    return { selected: null, reason: 'theme_stopped' };
  }
  // CI 修正が未取得の予約を譲り受けた場合、同伴は queued のまま再評価する。
  if (!activeTaskIds(await readThemeActiveSet(prisma, themeId)).includes(taskId)) {
    return { selected: null, reason: 'reservation_replaced' };
  }
  log.info({ themeId, taskId, running: ids }, 'companion task selected and enqueued');
  logCycleEvent('task.enqueued', {
    theme: themeId,
    task: taskId,
    role: 'companion',
    running: ids.length,
    msg: 'companion task selected and enqueued (parallel within the theme)',
  });
  return { selected: taskId };
}
