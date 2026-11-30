/**
 * task-budget-override routes
 *
 * POST /workflow/tasks/:taskId/budget-override — sets one task's budget (USD)
 * without changing RAPITAS_TASK_BUDGET_USD or restarting. Thin layer: the
 * record and the resume live in services/workflow/task-budget-override.ts.
 *
 * Human-only, like release-halt: raising a cost ceiling is a decision the
 * workflow may not make for itself, so a request without X-Rapitas-Source
 * ui/operator (an agent shelling out to curl) is refused and recorded.
 */
import { Elysia } from 'elysia';
import { createLogger } from '../../../config/logger';
import {
  applyTaskBudgetOverride,
  type BudgetOverrideSource,
} from '../../../services/workflow/task-budget-override';
import { recordTransition } from '../../../services/workflow/transition-recorder';
import { isValidEntityId } from '../../../utils/common/id-validation';
import { humanSourceLabel } from '../../../utils/common/human-source';

const log = createLogger('routes:task-budget-override');

/** Who may override a budget, and the label recorded for each. */
const OVERRIDE_SOURCE_LABELS: Record<BudgetOverrideSource, string> = {
  ui: 'ユーザー操作',
  operator: 'オペレーター代理',
};

/** Minimum reason length, the same bar as a halt release's hypothesis. */
const MIN_REASON_CHARS = 10;

const taskBudgetOverrideRoutes = new Elysia({ prefix: '/workflow' }).post(
  '/tasks/:taskId/budget-override',
  async (ctx) => {
    const params = ctx.params as { taskId: string };
    if (!isValidEntityId(params.taskId)) {
      ctx.set.status = 400;
      return { success: false, error: 'invalid taskId' };
    }
    const taskId = Number(params.taskId);

    const headers = ctx.headers as Record<string, string | undefined> | undefined;
    const rawSource = headers?.['x-rapitas-source'];
    const actorLabel = humanSourceLabel(rawSource, OVERRIDE_SOURCE_LABELS);
    if (!actorLabel) {
      log.warn(
        { taskId, source: rawSource ?? null, ua: headers?.['user-agent'] ?? null },
        '[budget-override] Rejected: missing X-Rapitas-Source header (likely an agent shell-call)',
      );
      await recordTransition({
        taskId,
        fromStatus: null,
        toStatus: 'draft',
        actor: 'system',
        cause: 'task_budget_override_blocked',
        metadata: { reason: 'missing X-Rapitas-Source header', source: rawSource ?? null },
        invariantViolation: true,
        invariantMessage: 'Agent attempted to override its own task budget',
      }).catch(() => {});
      ctx.set.status = 403;
      return {
        success: false,
        error:
          '予算の上書きは人間の操作が必要です（X-Rapitas-Source ヘッダが必要）。エージェントは自身の費用上限を変更できません。',
      };
    }
    // humanSourceLabel only resolves own keys of the table, so this is ui or operator.
    const source = String(rawSource).toLowerCase() as BudgetOverrideSource;

    const body = ctx.body as { budgetUsd?: unknown; reason?: unknown } | null;
    const budgetUsd = body?.budgetUsd;
    if (typeof budgetUsd !== 'number' || !Number.isFinite(budgetUsd) || budgetUsd <= 0) {
      ctx.set.status = 400;
      return {
        success: false,
        error: 'budgetUsd には 0 より大きい有限の数値（USD）を指定してください。',
      };
    }
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < MIN_REASON_CHARS) {
      ctx.set.status = 400;
      return {
        success: false,
        error: `上限を変える理由（reason）を ${MIN_REASON_CHARS} 文字以上で指定してください。`,
      };
    }

    const result = await applyTaskBudgetOverride(taskId, {
      budgetUsd,
      reason,
      source,
      actorLabel,
    });
    if (!result.ok) {
      ctx.set.status = result.reason === 'not_found' ? 404 : 500;
      return { success: false, error: result.reason };
    }
    return { success: true, ...result };
  },
);

export default taskBudgetOverrideRoutes;
