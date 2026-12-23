/**
 * goal-study-summary
 *
 * Fixed aggregation of a goal's results per kind: the newest three scores, the
 * pass line judged on the latest one, and the field missed most across those
 * three. No model is involved, and nothing here reaches a milestone.
 */
import {
  loadStoredConfig,
  parseStoredList,
  requireGoal,
  type StudyConfig,
  type StudyConfigDb,
} from './goal-study-config';
import type { StudyMistake } from './goal-study-result';

/** How many of the newest results each kind shows. */
const RECENT_COUNT = 3;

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

/**
 * Read a goal's config and results and summarize them.
 *
 * @param db - Prisma slice / DB
 * @param projectId - Goal id / ゴールID
 * @returns The goal id and one summary per kind / ゴールIDと種類ごとの集計
 * @throws {NotFoundError} When the goal does not exist / ゴールが無い場合
 */
export async function loadStudySummary(db: StudySummaryDb, projectId: number) {
  await requireGoal(db, projectId);
  const config = await loadStoredConfig(db, projectId);
  const rows = await db.goalStudyResult.findMany({ where: { projectId } });
  const results = rows.map((row) => ({
    ...row,
    mistakes: parseStoredList<StudyMistake>(row.mistakesJson),
  }));
  return { projectId, kinds: summarizeStudy(config, results) };
}
