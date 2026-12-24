/**
 * screen-design-rule routes
 *
 * Lists pending design-rule proposals and takes a person's approval or
 * rejection. Thin layer over screen-design-rule-review.ts; the client sends only
 * the proposal id, never the rule text.
 */
import { Elysia } from 'elysia';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { AppError } from '../../middleware/error-handler';
import { createTask } from '../../services/task/task-mutations';
import {
  approveDesignRule,
  rejectDesignRule,
  type ReviewDeps,
} from '../../services/workflow/screen-mock/screen-design-rule-review';
import { listProposals } from '../../services/workflow/screen-mock/screen-design-rule-store';
import { humanSourceLabel } from '../../utils/common/human-source';
import { isValidEntityId } from '../../utils/common/id-validation';

const log = createLogger('routes:screen-design-rule');

// NOTE: Not authentication — it stops an agent's shell call from answering for the person.
const SOURCE_LABELS: Record<string, string> = { ui: 'ユーザー操作' };

const defaultDeps = (): ReviewDeps => ({
  db: prisma as unknown as ReviewDeps['db'],
  createTask: (input) => createTask(prisma as never, input),
});

/**
 * Build the routes.
 *
 * @param deps - Database and task creation; replaced by tests / 依存（テストで差し替え）
 * @returns The Elysia plugin / ルート
 */
export function createScreenDesignRuleRoutes(deps: () => ReviewDeps = defaultDeps) {
  const answer = async (
    ctx: {
      params: unknown;
      headers: unknown;
      set: { status?: number | string };
    },
    act: (id: number) => Promise<Record<string, unknown> | void>,
  ) => {
    const { id } = ctx.params as { id: string };
    const source = (ctx.headers as Record<string, string | undefined>)['x-rapitas-source'];
    if (!humanSourceLabel(source, SOURCE_LABELS)) {
      ctx.set.status = 403;
      return { success: false, error: '提案への回答は画面からの操作が必要です。' };
    }
    if (!isValidEntityId(id)) {
      ctx.set.status = 400;
      return { success: false, error: 'invalid id' };
    }
    try {
      return { success: true, ...(await act(Number(id))) };
    } catch (err) {
      log.warn({ err, proposalId: id }, '[screen-design-rule] answer failed');
      const known = err instanceof AppError;
      ctx.set.status = known ? err.statusCode : 500;
      return { success: false, error: known ? err.message : '処理に失敗しました。' };
    }
  };

  return new Elysia({ prefix: '/workflow' })
    .get('/screen-design-rules', async () => ({
      proposals: (await listProposals(deps().db))
        .filter((p) => p.status === 'pending')
        .map(({ id, rule, docPath, evidence }) => ({ id, rule, docPath, evidence })),
    }))
    .post('/screen-design-rules/:id/approve', (ctx) =>
      answer(ctx, (id) => approveDesignRule(deps(), id)),
    )
    .post('/screen-design-rules/:id/reject', (ctx) =>
      answer(ctx, (id) => rejectDesignRule(deps(), id)),
    );
}

export default createScreenDesignRuleRoutes();
