/**
 * supervisor-lessons-routes
 *
 * HTTP entry for importing / revoking the external supervisor's lessons
 * (operator decision D1-2). Mounted under `/knowledge` by
 * routes/memory/knowledge.ts. Requires `X-Rapitas-Source: supervisor` so an
 * agent's plain curl cannot pass as the supervisor by accident.
 * NOT responsible for the import rules (supervisor-lessons.ts).
 */
import { Elysia, t } from 'elysia';
import { createLogger } from '../../config/logger';
import { HTTP_STATUS } from '../../utils/common/http-status';
import { importSupervisorLessons, revokeSupervisorLesson } from './supervisor-lessons';

const log = createLogger('memory:supervisor-lessons');

/** Header value that marks a supervisor call. */
export const SUPERVISOR_SOURCE_HEADER_VALUE = 'supervisor';

function isSupervisor(headers: Record<string, string | undefined>): boolean {
  return headers['x-rapitas-source']?.trim().toLowerCase() === SUPERVISOR_SOURCE_HEADER_VALUE;
}

/** `/supervisor-lessons` routes (prefix comes from the mounting router). */
export const supervisorLessonRoutes = new Elysia()
  .post(
    '/supervisor-lessons',
    async ({ body, headers, set }) => {
      if (!isSupervisor(headers)) {
        log.warn(
          { source: headers['x-rapitas-source'] ?? null },
          '[supervisor-lessons] rejected: no supervisor header',
        );
        set.status = HTTP_STATUS.FORBIDDEN;
        return { error: 'X-Rapitas-Source: supervisor is required' };
      }
      const result = await importSupervisorLessons(body.lessons);
      if (!result.ok) {
        set.status = HTTP_STATUS.BAD_REQUEST;
        return { error: 'invalid lessons', details: result.errors };
      }
      return { results: result.results };
    },
    { body: t.Object({ lessons: t.Array(t.Unknown()) }) },
  )
  .post(
    '/supervisor-lessons/:slug/revoke',
    async ({ params, headers, set }) => {
      if (!isSupervisor(headers)) {
        set.status = HTTP_STATUS.FORBIDDEN;
        return { error: 'X-Rapitas-Source: supervisor is required' };
      }
      const result = await revokeSupervisorLesson(params.slug);
      if (!result.revoked) {
        set.status = HTTP_STATUS.NOT_FOUND;
        return { error: 'lesson not found' };
      }
      return result;
    },
    { params: t.Object({ slug: t.String() }) },
  );
