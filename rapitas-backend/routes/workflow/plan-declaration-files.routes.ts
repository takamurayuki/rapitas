/**
 * plan-declaration-files routes
 *
 * POST /workflow/tasks/:taskId/plan-declaration/files — a person adds named
 * files to the approved plan's declaration without sending the plan back to the
 * planner. Thin layer: checks the caller and the body; the state change lives in
 * handlers/resume/declaration-addition-apply.ts.
 */
import { Elysia } from 'elysia';
import { createLogger } from '../../config/logger';
import { AppError } from '../../middleware/error-handler';
import { validateAdditionPaths } from '../../services/workflow/plan-declaration-add/declaration-addition';
import { humanSourceLabel } from '../../utils/common/human-source';
import { isValidEntityId } from '../../utils/common/id-validation';
import { applyDeclarationAddition } from './handlers/resume/declaration-addition-apply';

const log = createLogger('routes:plan-declaration-files');

// NOTE: Same labels as answer-question: answer records tell a proxy from a person by them.
const SOURCE_LABELS: Record<string, string> = {
  ui: 'ユーザー選択',
  operator: 'オペレーター代理回答',
};

const planDeclarationFilesRoutes = new Elysia({ prefix: '/workflow' }).post(
  '/tasks/:taskId/plan-declaration/files',
  async (ctx) => {
    const { taskId: rawTaskId } = ctx.params as { taskId: string };
    const headers = ctx.headers as Record<string, string | undefined> | undefined;
    const rawSource = headers?.['x-rapitas-source'];
    const refuse = (status: number, error: string, extra?: Record<string, unknown>) => {
      log.warn(
        { taskId: rawTaskId, source: rawSource ?? null, error, ...extra },
        '[plan-declaration-files] Rejected',
      );
      ctx.set.status = status;
      return { success: false, error, ...extra };
    };

    // 400, not 403 as release-halt answers: the task's boundary table specifies it.
    const sourceLabel = humanSourceLabel(rawSource, SOURCE_LABELS);
    if (!sourceLabel) {
      return refuse(
        400,
        '計画の宣言へのファイル追加は人間の操作が必要です（X-Rapitas-Source ヘッダが必要）。',
      );
    }
    if (!isValidEntityId(rawTaskId)) return refuse(400, 'invalid taskId');

    const body = ctx.body as { files?: unknown; reason?: unknown } | null | undefined;
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (!Array.isArray(body?.files) || body.files.length === 0 || !reason) {
      return refuse(400, 'files（1件以上の配列）と reason（空でない文字列）を指定してください。');
    }
    const paths = validateAdditionPaths(body.files);
    if (!paths.ok) {
      return refuse(400, '追加できないパスがあります。何も追加していません。', {
        rejected: paths.rejected,
      });
    }

    try {
      const result = await applyDeclarationAddition({
        taskId: Number(rawTaskId),
        files: paths.files,
        reason,
        source: (rawSource as string).toLowerCase(),
        sourceLabel,
      });
      return { success: true, ...result };
    } catch (err) {
      if (err instanceof AppError) return refuse(err.statusCode, err.code ?? err.message);
      throw err;
    }
  },
);

export default planDeclarationFilesRoutes;
