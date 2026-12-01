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
  measureTickStages,
  summarizeStages,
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
  // Received through onReport so a throwing advance still has its breakdown.
  const measured: { report?: TickStageReport } = {};
  const halt = (taskId: number) =>
    timeStage('iteration_budget', () => input.haltIfExceeded(taskId));
  try {
    await measureTickStages(
      themeId,
      async () => {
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
      },
      (report) => {
        measured.report = report;
      },
    );
  } finally {
    releaseSection();
    const tookMs = Date.now() - t0;
    // NOTE: diagnostic instrumentation for concern #966 (event-loop-lag WARN,
    // "steady-state" cluster) — helps pin down which theme's dispatch was slow.
    // NOTE(task 1681): the stage breakdown moved onto the WARN itself — the daily
    // log file keeps only warn and above, so the former info line was lost.
    // The message is unchanged (log filters match it).
    if (tookMs > 1000) {
      const stages = measured.report ? summarizeStages(measured.report) : {};
      log.warn({ themeId, tookMs, ...stages }, 'Slow theme advance');
    }
  }
}
