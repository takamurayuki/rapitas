/**
 * advance-theme
 *
 * One scheduler step for one running theme: the head's repair check,
 * iteration budget and advance (or a new head selection), then the
 * companions. Moved out of theme-auto-run-scheduler.ts (file-size limit,
 * task 1673). Not responsible for ordering themes or the tick loop.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { checkThemeRepairBeforeSelection } from '../ci-wait/ci-repair-admission';
import { advanceActiveTask } from '../auto-run-advance-active';
import { advanceCompanions } from '../parallel/advance-companions';
import { selectAndEnqueueNextTask } from '../auto-run-advance-select';
import { markEventLoopSection } from '../../../system/event-loop-lag-watchdog';
import {
  formatStages,
  measureTickStages,
  timeStage,
  type TickStageReport,
} from './tick-stage-timer';

const log = createLogger('theme-auto-run-scheduler');

/** Inputs of {@link advanceThemeOnce}. */
export interface AdvanceThemeInput {
  themeId: number;
  currentTaskId: number | null;
  order: 'priority' | 'created';
  globalActive: number;
  lastRunAt: string | null;
  companionTasksJson?: string | null;
  barrierHoldSince: Map<number, number>;
  /** The scheduler's iteration-budget halt; true = halted. */
  haltIfExceeded: (taskId: number) => Promise<boolean>;
}

/**
 * Advance a single running theme by one step.
 *
 * @param input - Theme state read this tick and the scheduler's hooks / テーマの状態とフック
 */
export async function advanceThemeOnce(input: AdvanceThemeInput): Promise<void> {
  const { themeId, currentTaskId, order, globalActive, lastRunAt, barrierHoldSince } = input;
  const t0 = Date.now();
  // NOTE(task 1040): registers this section so a concurrent event-loop-lag
  // WARN names advanceTheme as the likely culprit (concern #1040 — this
  // path was previously invisible to the watchdog's activeSections diagnostic).
  const releaseSection = markEventLoopSection('theme-auto-run-scheduler:advanceTheme');
  let report: TickStageReport | null = null;
  const halt = (taskId: number) =>
    timeStage('iteration_budget', () => input.haltIfExceeded(taskId));
  try {
    report = await measureTickStages(themeId, async () => {
      if (currentTaskId) {
        await timeStage('repair_check', () => checkThemeRepairBeforeSelection(prisma, themeId));
        if (!(await halt(currentTaskId))) {
          await timeStage('active_advance', () =>
            advanceActiveTask(
              prisma,
              themeId,
              currentTaskId,
              order,
              globalActive,
              lastRunAt,
              barrierHoldSince,
            ),
          );
        }
      } else {
        await selectAndEnqueueNextTask(prisma, themeId, order, globalActive, barrierHoldSince);
      }
      // Task 1552: companions get the same per-task step, then a free
      // per-theme slot is filled. With per-theme limit 1 and no companions
      // this reads nothing beyond the settings row.
      await advanceCompanions(
        prisma,
        themeId,
        input.companionTasksJson,
        order,
        globalActive,
        barrierHoldSince,
        { haltIfExceeded: halt, select: true },
      );
    });
  } finally {
    releaseSection();
    const tookMs = Date.now() - t0;
    // NOTE: diagnostic instrumentation for concern #966 (event-loop-lag WARN,
    // "steady-state" cluster) — helps pin down which theme's dispatch was slow.
    // The WARN keeps its exact arguments (log filters match them); the stage
    // breakdown (task 1673) goes to a separate info line.
    if (tookMs > 1000) {
      log.warn({ themeId, tookMs }, 'Slow theme advance');
      if (report)
        log.info({ themeId, tookMs, stages: formatStages(report) }, 'Slow theme advance stages');
    }
  }
}
