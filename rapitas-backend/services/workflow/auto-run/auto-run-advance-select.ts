/**
 * auto-run-advance-select
 *
 * The no-current-task branch of the auto-run scheduler's advance step:
 * global concurrency gate, resource/calendar-slot/merge-barrier holds (auto-run-advance-
 * gates.ts), self-deploy restart checks, next-task selection and enqueue.
 * The all_done/all_blocked idle path lives in tick/head-selection-outcome.ts.
 * Not responsible for resolving the CURRENT task (see auto-run-advance-active).
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { maybeRestartForUpdate } from './dev-restart-on-dry';
import { logCycleEvent } from '../../observability';
import {
  clearConcurrencyWaiter,
  noteConcurrencyWaiter,
  resolveAutoRunMaxConcurrency,
  shouldYieldToHigherPriorityTheme,
} from './auto-run-concurrency';
import { overlappingFiles, selectNextTask, recentThemeSuccessRate } from './auto-run-selection';
import { openPrFilesExcept } from './auto-run-scope-overlap';
// Namespace import: tests mock open-pr-files-cache with only the theme lookup.
import * as openPrCache from './open-pr-files-cache';
import { delegateToCompanionSelection } from './parallel/companion-entry';
import { countGlobalActiveSlots } from './parallel/global-active-slots';
import { buildHeadParallelFilter } from './parallel/head-parallel-filter';
import {
  checkResourceContentionGate,
  checkCalendarSlotGate,
  checkMergeBarrierGate,
} from './auto-run-advance-gates';
import * as overlap from './auto-run-advance-scope';
import { setCurrentTask } from './theme-auto-run-service';
import { broadcastAutoRunUpdateImpl } from './auto-run-lifecycle';
import { WorkflowQueueService } from '../workflow-queue';
import { isDispatchHeldByRestartWait } from '../../scheduling/auto-restart-merged-code/boundary/restart-hold-state';
import {
  checkThemeRepairBeforeSelection,
  reserveNormalSelection,
} from './ci-wait/ci-repair-admission';
import { releaseCiRepairDependencyWaits } from './ci-wait/ci-repair-dependency-release';
import { releaseThemeSlot } from './parallel/theme-active-set';
import {
  collectHeadSkipIds,
  handleNoWorkFound,
  resetStaleTerminalStatus,
} from './tick/head-selection-outcome';
import { timeStage, withTimedPlanReads } from './tick/tick-stage-timer';
import { noOpponentReuseContext, selectWithReuse } from './selection-reuse';
import type { ReusableFilter } from './parallel/parallel-filter';

const log = createLogger('theme-auto-run-scheduler');

/**
 * Select and enqueue the next eligible task for a running theme that has no
 * current task (the no-current-task branch of advanceTheme).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme to advance / 進めるテーマID
 * @param order - Task selection order / タスク選択順序
 * @param globalActive - Current global auto-run active count / グローバルアクティブ数
 * @param barrierHoldSince - Per-theme merge-barrier hold start (epoch ms), owned by the scheduler / マージバリア保留開始時刻
 */
export async function selectAndEnqueueNextTask(
  prisma: PrismaClient,
  themeId: number,
  order: 'priority' | 'created',
  globalActive: number,
  barrierHoldSince: Map<number, number>,
): Promise<void> {
  // Restart wait: no new task (head or companion) until merged code has activated.
  if (isDispatchHeldByRestartWait()) return;
  // Task 1785: a repair whose prerequisite finished must be visible to the check below.
  await timeStage('repair_check', () => releaseCiRepairDependencyWaits(prisma, themeId));
  if (await timeStage('repair_check', () => checkThemeRepairBeforeSelection(prisma, themeId)))
    return;
  // Task 1552: while the theme already runs a task (per-theme limit >= 2), a
  // free slot is a companion slot. A completion path calls this right after
  // promoting a companion to head, so selecting a head here would overwrite it.
  if (await delegateToCompanionSelection(prisma, themeId, order)) return;
  const active = globalActive;
  globalActive = await timeStage('slot_resource_gate', () =>
    countGlobalActiveSlots(prisma, active),
  );

  const { limit } = await timeStage('slot_resource_gate', () =>
    resolveAutoRunMaxConcurrency(prisma),
  );
  if (globalActive >= limit) {
    // Refused only for want of a slot: record it so a lower-priority theme
    // freeing a slot on its completion path leaves it to us (task 1543).
    await noteConcurrencyWaiter(prisma, themeId);
    return;
  }
  clearConcurrencyWaiter(themeId);
  const yieldDecision = await timeStage('slot_resource_gate', () =>
    shouldYieldToHigherPriorityTheme(prisma, themeId),
  );
  if (yieldDecision.yield) {
    log.info(
      { themeId, yieldTo: yieldDecision.to },
      '[ThemeAutoRunScheduler] Leaving the free slot to a higher-priority waiting theme',
    );
    return;
  }

  const gateActive = globalActive;
  const held = await timeStage('slot_resource_gate', () =>
    checkResourceContentionGate(prisma, themeId, gateActive),
  );
  if (held) return;
  if (await timeStage('slot_resource_gate', () => checkCalendarSlotGate(prisma, themeId))) return;

  const openAutoPrs = await timeStage('pr_ci_read', () =>
    openPrCache.getOpenAutoPrsForTheme(prisma, themeId).catch(() => []),
  );
  const repositoryPrs =
    typeof openPrCache.getOpenAutoPrsForRepository === 'function'
      ? await timeStage('pr_ci_read', () =>
          openPrCache.getOpenAutoPrsForRepository(prisma, themeId).catch(() => openAutoPrs),
        )
      : openAutoPrs;
  const skipIds = await timeStage('candidate_fetch', () => collectHeadSkipIds(prisma, themeId));

  const scopeOverlap = withTimedPlanReads(
    await timeStage('pr_ci_read', () =>
      overlap.buildScopeOverlapContext(prisma, themeId, repositoryPrs).catch(() => null),
    ),
  );
  if (scopeOverlap === null || scopeOverlap?.ciWaitUnknown) return;
  const barrierPrs = openAutoPrs.filter(
    (pr) => !scopeOverlap?.confirmedCiWaitPrs?.has(pr.prNumber),
  );
  if (checkMergeBarrierGate(themeId, barrierPrs, barrierHoldSince)) return;

  // Self-deploy at the TASK BOUNDARY (event-driven). We reach here only between
  // tasks — the prior one finished and the next is not yet selected — so it is a
  // reliable 0-agent moment. The tick poll and the all_done branch both MISSED
  // continuous auto-run: with auto-create refilling the queue the theme rarely
  // reaches all_done, and the inter-task gap is shorter than the tick can sample
  // (observed: 0 restarts over 30 min while HEAD had moved). Firing it HERE
  // catches every task boundary. No-op unless HEAD moved + no live agents + not
  // rate-limited; if it restarts, the process exits and dev.js relaunches.
  if (await maybeRestartForUpdate(themeId)) return;

  // Merged-code boundary restart: merges NOT touching the loop machinery are
  // batched by the 15-min poller and activated here, at the same task
  // boundary, once every quiescence gate (executions, aux CLI children,
  // auto-merge tick, rate limit, UI quiet) passes. Placed AFTER
  // maybeRestartForUpdate (which returns above on fire) so the two restart
  // paths can never double-fire in one tick. Lazily imported behind the
  // TAURI gate: nothing but dev.js relaunches on exit 75, and test
  // environments must not load the scheduling module graph.
  if (process.env.TAURI_BUILD === 'true') {
    try {
      const { getAutoRestartMergedCodeScheduler } =
        await import('../../scheduling/auto-restart-merged-code');
      if (await getAutoRestartMergedCodeScheduler().evaluateBoundaryRestart()) return;
    } catch (err) {
      log.warn({ err }, '[ThemeAutoRunScheduler] Boundary merged-code restart check failed');
    }
  }

  // Learnable-band tiebreak (R6): recent success rate positions the target
  // complexity band; ties within a priority pick the task closest to it.
  const successRate = await recentThemeSuccessRate(prisma, themeId).catch(() => null);

  // Task 1552: tasks running in OTHER themes of the same repository (theme 49)
  // must not collide with the head either; undefined when there are none.
  let peerFailed = false;
  const peerFilter: ReusableFilter | undefined = await buildHeadParallelFilter(
    prisma,
    themeId,
  ).catch(() => {
    peerFailed = true;
    return undefined;
  });
  const parallelFilter = scopeOverlap?.ciWaitPrFiles?.length
    ? overlap.filterCiWaitOverlap(scopeOverlap, peerFilter)
    : peerFilter;
  const selectArgs = [
    prisma,
    themeId,
    order,
    skipIds,
    globalActive,
    successRate,
    scopeOverlap,
  ] as const;
  // Task 1673: reuse a stored refusal while nothing judged on changed. A
  // failed peer read, or a peer filter without context, always judges.
  const context = peerFailed
    ? null
    : peerFilter
      ? (peerFilter.reuseContext ?? null)
      : parallelFilter || scopeOverlap
        ? noOpponentReuseContext()
        : null;
  const result = await selectWithReuse(prisma, {
    input: {
      themeId,
      role: 'head',
      order,
      skipIds,
      globalActive,
      successRate,
      opponents: context?.opponents ?? [],
      cwd: context?.cwd ?? null,
      scope: scopeOverlap,
    },
    context,
    // Without peers the call keeps its pre-task 7-argument shape exactly.
    run: () =>
      parallelFilter
        ? selectNextTask(...selectArgs, parallelFilter)
        : selectNextTask(...selectArgs),
  });

  // Observability (task 573 B3): record WHY each passed-over candidate was
  // deferred — the involved open PRs and the exact overlapping files.
  if (result.found && result.deferred && result.deferred.length > 0 && scopeOverlap) {
    for (const deferredId of result.deferred) {
      const planFiles = await scopeOverlap.getPlanFiles(deferredId).catch(() => []);
      logCycleEvent('task.deferred', {
        theme: themeId,
        task: deferredId,
        cause: 'scope_overlap',
        prNumbers: repositoryPrs.map((p) => p.prNumber),
        files: overlappingFiles(planFiles, openPrFilesExcept(scopeOverlap, deferredId)).slice(
          0,
          20,
        ),
        selected: result.taskId,
        msg: 'candidate deferred — plan files overlap an open auto-PR',
      });
    }
  }

  if (result.rejected && result.rejected.length > 0) {
    const { logParallelRejections } = await import('./parallel/companion-selection');
    logParallelRejections(themeId, result.rejected, 'head');
  }
  if (!result.found) {
    // 'parallel_conflict' (task 1552) deliberately skips handleNoWorkFound:
    // work exists, it only waits for the other theme's task, so no refill/idle.
    if (result.reason === 'all_done' || result.reason === 'all_blocked') {
      await handleNoWorkFound(prisma, themeId, result.reason === 'all_blocked');
    }
    return;
  }

  const taskId = result.taskId;
  const transactional = typeof prisma.$transaction === 'function';
  if (transactional && !(await reserveNormalSelection(prisma, themeId, taskId, false))) return;

  await resetStaleTerminalStatus(prisma, taskId);

  try {
    await WorkflowQueueService.getInstance().enqueue({ taskId, themeId, priority: 50 });
    if (!transactional) await setCurrentTask(themeId, taskId);
    broadcastAutoRunUpdateImpl(themeId);
    log.info(`[ThemeAutoRunScheduler] Enqueued task ${taskId} for theme ${themeId}`);
    logCycleEvent('task.enqueued', {
      theme: themeId,
      task: taskId,
      msg: 'next task selected and enqueued',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('already in the queue')) {
      if (!transactional) await setCurrentTask(themeId, taskId);
      log.warn(`[ThemeAutoRunScheduler] Task ${taskId} was already queued; tracking it`);
    } else {
      if (transactional) await releaseThemeSlot(prisma, themeId, taskId, 'released');
      log.error({ err }, `[ThemeAutoRunScheduler] Failed to enqueue task ${taskId}`);
    }
  }
}
