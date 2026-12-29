/**
 * goal-study-router
 *
 * Router factory for learning results: the goal's kinds and fields, one result
 * on a task, and the goal's summary. Thin layer over services/goals; the factory
 * takes its database and clock so tests need neither Prisma nor real time.
 */
import { Elysia, t } from 'elysia';
import { ValidationError } from '../../middleware/error-handler';
import { isValidEntityId } from '../../utils/common/id-validation';
import { readStudyConfig, saveStudyConfig } from '../../services/goals/goal-study-config';
import { saveStudyResult, type StudyResultDb } from '../../services/goals/goal-study-result';
import { loadStudySummary, type StudySummaryDb } from '../../services/goals/goal-study-summary';

/** Everything the three services need from the database. */
export type StudyDb = StudyResultDb &
  Pick<StudySummaryDb, 'pomodoroSession'> & {
    goalStudyResult: StudyResultDb['goalStudyResult'] & StudySummaryDb['goalStudyResult'];
  };

function entityId(raw: string): number {
  if (!isValidEntityId(raw)) throw new ValidationError('無効なIDです');
  return Number(raw);
}

/**
 * Build the learning result routes.
 *
 * @param db - Prisma slice the services use / DB
 * @param clock - Current time provider / 現在時刻
 * @returns The Elysia router / ルーター
 */
export function createGoalStudyRouter(db: StudyDb, clock: () => Date = () => new Date()) {
  const params = t.Object({ id: t.String() });
  // NOTE: Bodies stay untyped here so the services are the single place that
  // judges them and no undeclared property is silently stripped.
  const body = t.Unknown();
  return new Elysia()
    .get('/goals/:id/study-config', ({ params }) => readStudyConfig(db, entityId(params.id)), {
      params,
    })
    .put(
      '/goals/:id/study-config',
      ({ params, body }) => saveStudyConfig(db, entityId(params.id), body),
      { params, body },
    )
    .post(
      '/tasks/:id/study-results',
      ({ params, body }) => saveStudyResult(db, entityId(params.id), body, clock()),
      { params, body },
    )
    .get(
      '/goals/:id/study-summary',
      ({ params }) => loadStudySummary(db, entityId(params.id), clock()),
      { params },
    );
}
