/**
 * screen-usage routes
 *
 * The 14-day screen usage follow-up of one task (#2285): read it, answer it once, approve
 * the proposed redo (which files one task) or dismiss it. Every write accepts only the
 * person's own screen (X-Rapitas-Source: ui), because a redo may be filed only after their
 * own approval; `operator` is refused too. The header is self-declared, not authentication.
 */
import { Elysia } from 'elysia';
import { AppError, ValidationError } from '../../middleware/error-handler';
import { humanSourceLabel } from '../../utils/common/human-source';
import { isValidEntityId } from '../../utils/common/id-validation';
import {
  answerScreenUsage,
  approveScreenUsageRedo,
  dismissScreenUsageRedo,
  getScreenUsage,
  type ScreenUsageDeps,
} from '../../services/goals/screen-usage-answer';

function parseTaskId(raw: string): number {
  if (!isValidEntityId(raw)) throw new ValidationError('無効なIDです');
  return Number(raw);
}

function assertPerson(headers: Record<string, string | undefined>): void {
  if (!humanSourceLabel(headers['x-rapitas-source'], { ui: 'ui' })) {
    throw new AppError(403, '本人が画面で操作する必要があります', 'screen_usage_requires_user');
  }
}

/**
 * Build the routes over replaceable dependencies.
 *
 * @param deps - Database and publication step / 差し替える依存
 * @returns The Elysia plugin / ルート
 */
export function createScreenUsageRoutes(deps: ScreenUsageDeps = {}) {
  return new Elysia({ prefix: '/workflow' })
    .get('/tasks/:taskId/screen-usage', ({ params }) =>
      getScreenUsage(parseTaskId(params.taskId), deps),
    )
    .post('/tasks/:taskId/screen-usage/answer', ({ params, body, headers }) => {
      assertPerson(headers);
      const input = (body ?? {}) as { choice?: unknown; reason?: unknown };
      return answerScreenUsage(parseTaskId(params.taskId), input.choice, input.reason, deps);
    })
    .post('/tasks/:taskId/screen-usage/approve', ({ params, headers }) => {
      assertPerson(headers);
      return approveScreenUsageRedo(parseTaskId(params.taskId), deps);
    })
    .post('/tasks/:taskId/screen-usage/dismiss', ({ params, headers }) => {
      assertPerson(headers);
      return dismissScreenUsageRedo(parseTaskId(params.taskId), deps);
    });
}

export default createScreenUsageRoutes();
