/**
 * requirement-intake-completion-watch
 *
 * Finds tasks that reached `done` and runs the intake for their themes. It scans
 * rather than hooks because many completion paths never call onTaskCompleted.
 * Not responsible for scheduling itself: it rides the workflow reconciler's ticks.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { getDisabledThemeIds } from './theme-backlog-override-service';
import { runRequirementIntakeForTheme } from './requirement-intake-theme-trigger';
import type { IntakeOutcome } from './requirement-intake-outcome';

const log = createLogger('scheduling:requirement-intake-watch');

const MINUTE_MS = 60_000;
/** How far back a freshly started process looks: the daily intake's interval. */
const STARTUP_LOOKBACK_MS = 24 * 60 * MINUTE_MS;
/** Re-read window for writes that stamped `updatedAt` before committing. */
const OVERLAP_MS = 2 * MINUTE_MS;
/** Waits between retries while a finished setup task's result is not merged yet. */
const RETRY_DELAYS_MS = [5, 10, 20, 40, 60, 60].map((m) => m * MINUTE_MS);

/** A `done` task, as far as the watch cares. */
export interface CompletedTaskRow {
  id: number;
  themeId: number | null;
  completedAt: Date | null;
  updatedAt: Date;
}

/** Collaborators of the watch, injectable for tests. */
export interface CompletionWatchDeps {
  now: () => number;
  listThemes: () => Promise<Array<{ id: number; workingDirectory: string | null }>>;
  listDoneTasks: (themeIds: number[], since: Date) => Promise<CompletedTaskRow[]>;
  hasRequirementsDocument: (workingDirectory: string) => boolean;
  runIntake: (themeId: number) => Promise<IntakeOutcome | null>;
}

/**
 * Create a watch with its own cursor, handled completions and retry state.
 *
 * @param deps - Collaborators / 依存
 * @returns `pass`, which is single-flight and never throws / 1周回を実行する関数
 */
export function createCompletionWatch(deps: CompletionWatchDeps): { pass: () => Promise<void> } {
  const floor = deps.now() - STARTUP_LOOKBACK_MS;
  let cursor = floor;
  let running = false;
  const handled = new Set<string>();
  const retries = new Map<number, { scheduled: number; at: number }>();

  async function scan(): Promise<void> {
    const startedAt = deps.now();
    const themes = await deps.listThemes();
    const dirs = new Map(themes.map((t) => [t.id, t.workingDirectory]));
    const rows = themes.length ? await deps.listDoneTasks([...dirs.keys()], new Date(cursor)) : [];
    // Advanced only after the query succeeded, so a failed pass loses nothing.
    cursor = Math.max(floor, startedAt - OVERLAP_MS);

    const due = new Set<number>();
    for (const row of rows) {
      const key = `${row.id}:${row.completedAt?.getTime() ?? 'none'}`;
      if (row.themeId === null || handled.has(key)) continue;
      // An old `done` task that was merely edited is not a completion.
      if (row.completedAt && row.completedAt.getTime() < floor) continue;
      handled.add(key);
      const dir = dirs.get(row.themeId);
      if (!dir || !deps.hasRequirementsDocument(dir)) continue;
      due.add(row.themeId);
      retries.delete(row.themeId); // the situation changed: try now and restart the delays
    }
    for (const [themeId, retry] of retries) {
      if (!dirs.has(themeId)) retries.delete(themeId);
      else if (retry.at <= startedAt) due.add(themeId);
    }

    for (const themeId of due) await intake(themeId, startedAt);
  }

  async function intake(themeId: number, startedAt: number): Promise<void> {
    const retry = retries.get(themeId);
    let outcome: IntakeOutcome | null = null;
    try {
      outcome = await deps.runIntake(themeId);
    } catch (err) {
      log.warn({ err, themeId }, 'Intake after completion failed (non-fatal)');
    }
    const unmerged = outcome?.kind === 'environment_pending' && outcome.setupDone === true;
    // A failed retry keeps its chain; a first failure is left to the daily intake.
    if (!unmerged && !(outcome === null && retry)) {
      retries.delete(themeId);
      return;
    }
    const scheduled = retry?.scheduled ?? 0;
    if (scheduled >= RETRY_DELAYS_MS.length) {
      retries.delete(themeId);
      log.warn({ themeId }, 'Gave up retrying; the daily intake will pick this theme up');
      return;
    }
    retries.set(themeId, { scheduled: scheduled + 1, at: startedAt + RETRY_DELAYS_MS[scheduled] });
  }

  return {
    async pass() {
      if (running) return;
      running = true;
      try {
        await scan();
      } catch (err) {
        log.warn({ err }, 'Completion watch pass failed (non-fatal)');
      } finally {
        running = false;
      }
    },
  };
}

function defaultWatchDeps(): CompletionWatchDeps {
  return {
    now: () => Date.now(),
    listThemes: async () => {
      const disabled = await getDisabledThemeIds('requirement_intake');
      return prisma.theme.findMany({
        where: {
          workingDirectory: { not: null },
          ...(disabled.size > 0 ? { id: { notIn: [...disabled] } } : {}),
        },
        select: { id: true, workingDirectory: true },
      });
    },
    // NOTE: themeId + status hits the [status, themeId] index; never filter through
    // AgentExecution here (full-table scan).
    listDoneTasks: (themeIds, since) =>
      prisma.task.findMany({
        where: { themeId: { in: themeIds }, status: 'done', updatedAt: { gte: since } },
        select: { id: true, themeId: true, completedAt: true, updatedAt: true },
      }),
    hasRequirementsDocument: (dir) => existsSync(join(dir, 'docs', 'requirements.md')),
    runIntake: (themeId) => runRequirementIntakeForTheme(themeId),
  };
}

let watch: ReturnType<typeof createCompletionWatch> | null = null;

/** Run one pass of the process-wide watch. */
export async function runRequirementIntakeCompletionPass(): Promise<void> {
  watch ??= createCompletionWatch(defaultWatchDeps());
  await watch.pass();
}
