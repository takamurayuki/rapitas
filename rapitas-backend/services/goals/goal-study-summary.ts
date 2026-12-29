/**
 * goal-study-summary
 *
 * Fixed aggregation of a goal's results per kind: the newest three scores, the
 * pass line judged on the latest one, and the field missed most across those
 * three. Study time is the sum of the pomodoros completed on the goal's tasks.
 * No model is involved, and nothing here reaches a milestone.
 */
import {
  loadStoredConfig,
  parseStoredList,
  requireGoal,
  type StudyConfig,
  type StudyConfigDb,
} from './goal-study-config';
import { COUNTED_POMODORO_WHERE } from './goal-pomodoro';
import type { StudyMistake } from './goal-study-result';

/** How many of the newest results each kind shows. */
const RECENT_COUNT = 3;

/** Width of the recent study time window. */
const RECENT_STUDY_MS = 7 * 24 * 60 * 60 * 1000;

const STATUS_TEXT = {
  none: 'まだ結果がありません',
  pass: '合格ライン以上',
  below: '直近は合格ライン未満',
} as const;

export type StudyStatus = keyof typeof STATUS_TEXT;

export interface StudyResultRow {
  id: number;
  taskId: number | null;
  kindId: string;
  score: number;
  solvedOn: string;
  mistakes: StudyMistake[];
}

/** The slice of Prisma reading a summary uses. */
export interface StudySummaryDb extends StudyConfigDb {
  goalStudyResult: {
    findMany(args: {
      where: { projectId: number };
    }): Promise<(Omit<StudyResultRow, 'mistakes'> & { mistakesJson: string })[]>;
  };
  pomodoroSession: {
    findMany(args: {
      where: typeof COUNTED_POMODORO_WHERE & { task: { projectId: number } };
      select: { duration: true; completedAt: true };
    }): Promise<{ duration: number; completedAt: Date | null }[]>;
  };
}

/**
 * Summarize results per configured kind. The input order does not matter.
 *
 * @param config - The goal's kinds and fields / 設定
 * @param results - The goal's results, any order / 結果
 * @returns One entry per kind, in list order / 種類ごとの集計
 */
export function summarizeStudy(config: StudyConfig, results: StudyResultRow[]) {
  return config.kinds.map((kind) => {
    // Same day: the larger id was recorded later, so it is the newer one.
    const newest = results
      .filter((r) => r.kindId === kind.id)
      .sort((a, b) => b.solvedOn.localeCompare(a.solvedOn) || b.id - a.id)
      .slice(0, RECENT_COUNT);
    const status: StudyStatus =
      newest.length === 0 ? 'none' : newest[0].score >= kind.passingScore ? 'pass' : 'below';

    let weakestField: { id: string; name: string; count: number } | null = null;
    for (const field of config.fields) {
      const count = newest
        .flatMap((r) => r.mistakes)
        .filter((m) => m.fieldId === field.id)
        .reduce((sum, m) => sum + m.count, 0);
      // Strictly greater, so a tie keeps the field listed first and 0 shows none.
      if (count > (weakestField?.count ?? 0)) {
        weakestField = { id: field.id, name: field.name, count };
      }
    }

    return {
      ...kind,
      recent: newest.map(({ id, taskId, score, solvedOn }) => ({ id, taskId, score, solvedOn })),
      status,
      statusText: STATUS_TEXT[status],
      weakestField,
    };
  });
}

/** Seconds are added up before rounding down, so partial minutes accumulate. */
async function loadStudyTime(db: StudySummaryDb, projectId: number, now: Date) {
  const sessions = await db.pomodoroSession.findMany({
    where: { ...COUNTED_POMODORO_WHERE, task: { projectId } },
    select: { duration: true, completedAt: true },
  });
  const since = now.getTime() - RECENT_STUDY_MS;
  let recent = 0;
  let total = 0;
  for (const { duration, completedAt } of sessions) {
    total += duration;
    const at = completedAt?.getTime();
    if (at !== undefined && at > since && at <= now.getTime()) recent += duration;
  }
  return { last7DaysMinutes: Math.floor(recent / 60), totalMinutes: Math.floor(total / 60) };
}

/**
 * Read a goal's config, results and study time and summarize them.
 *
 * @param db - Prisma slice / DB
 * @param projectId - Goal id / ゴールID
 * @param now - End of the recent study time window / 直近の学習時間の基準時刻
 * @returns The goal id, one summary per kind and the study time / ゴールID、種類ごとの集計、学習時間
 * @throws {NotFoundError} When the goal does not exist / ゴールが無い場合
 */
export async function loadStudySummary(db: StudySummaryDb, projectId: number, now: Date) {
  await requireGoal(db, projectId);
  const config = await loadStoredConfig(db, projectId);
  const rows = await db.goalStudyResult.findMany({ where: { projectId } });
  const results = rows.map((row) => ({
    ...row,
    mistakes: parseStoredList<StudyMistake>(row.mistakesJson),
  }));
  const studyTime = await loadStudyTime(db, projectId, now);
  return { projectId, kinds: summarizeStudy(config, results), studyTime };
}
