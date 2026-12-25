/**
 * screen-result-diff routes
 *
 * GET /workflow/tasks/:taskId/screen-result-diff — the code diff the result check shows when the
 * task changed no screen file (#2311). Thin layer over
 * services/workflow/screen-mock/screen-result-diff.ts.
 */
import { Elysia } from 'elysia';
import { createLogger } from '../../config/logger';
import { isValidEntityId } from '../../utils/common/id-validation';
import { readScreenResultDiff } from '../../services/workflow/screen-mock/screen-result-diff';

const log = createLogger('screen-result-diff');

const screenResultDiffRoutes = new Elysia({ prefix: '/workflow' }).get(
  '/tasks/:taskId/screen-result-diff',
  async ({ params, set }) => {
    // NOTE: no-store — a fixed round gets a new diff at the same path.
    set.headers['Cache-Control'] = 'no-store';
    try {
      const result = isValidEntityId(params.taskId)
        ? await readScreenResultDiff(Number(params.taskId))
        : null;
      if (result) return result;
      set.status = 404;
      return { success: false, error: 'not found' };
    } catch (err) {
      log.warn({ err, taskId: params.taskId }, '[screen-result-diff] the diff could not be read');
      set.status = 500;
      return { success: false, error: 'diff could not be read' };
    }
  },
);

export default screenResultDiffRoutes;
