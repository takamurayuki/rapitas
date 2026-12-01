/**
 * theme-slot-release routes
 *
 * POST /workflow/tasks/:taskId/release-theme-slot — an operator frees the theme
 * slot of a task that cannot progress, without ending the task (task 1600; on
 * 2026-11-28 the only way to free 1590's slot was to mark it finished). Thin
 * layer: the release lives in services/workflow/auto-run/parallel/park-release.ts.
 *
 * Human-only, like release-halt: server-internal callers never go through HTTP,
 * so legitimate traffic carries X-Rapitas-Source and an agent's shell curl does
 * not. The header is resolved with humanSourceLabel (own keys only), so
 * `constructor` cannot pass the guard the way a plain object lookup let it.
 */
import { Elysia } from 'elysia';
import { createLogger } from '../../config/logger';
import { prisma } from '../../config/database';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { releaseThemeSlotByOperator } from '../../services/workflow/auto-run/parallel/park-release';
import { recordTransition } from '../../services/workflow/transition-recorder';
import { isValidEntityId } from '../../utils/common/id-validation';
import { humanSourceLabel } from '../../utils/common/human-source';

const log = createLogger('routes:theme-slot-release');

/** Who may free a slot, and the label recorded for each. */
const RELEASE_SOURCE_LABELS: Record<string, string> = {
  ui: 'ユーザー操作',
  operator: 'オペレーター代理',
};

/** Upper bound of the recorded reason. */
const MAX_REASON_CHARS = 500;

const themeSlotReleaseRoutes = new Elysia({ prefix: '/workflow' }).post(
  '/tasks/:taskId/release-theme-slot',
  async (ctx) => {
    const params = ctx.params as { taskId: string };
    if (!isValidEntityId(params.taskId)) {
      ctx.set.status = 400;
      return { success: false, error: 'invalid taskId' };
    }
    const taskId = Number(params.taskId);

    const headers = ctx.headers as Record<string, string | undefined> | undefined;
    const rawSource = headers?.['x-rapitas-source'];
    const source = humanSourceLabel(rawSource, RELEASE_SOURCE_LABELS);
    if (!source) {
      log.warn(
        { taskId, source: rawSource ?? null, ua: headers?.['user-agent'] ?? null },
        '[theme-slot-release] Rejected: missing X-Rapitas-Source header (likely an agent shell-call)',
      );
      await recordTransition({
        taskId,
        fromStatus: null,
        toStatus: 'draft',
        actor: 'system',
        cause: 'theme_slot_release_blocked',
        metadata: { reason: 'missing X-Rapitas-Source header', source: rawSource ?? null },
        invariantViolation: true,
        invariantMessage: 'Agent attempted to free a theme slot by itself',
      }).catch(() => {});
      ctx.set.status = 403;
      return {
        success: false,
        error: 'テーマの枠を手放すには人間の操作が必要です（X-Rapitas-Source ヘッダが必要）。',
      };
    }

    const body = ctx.body as { reason?: unknown } | null;
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (reason.length === 0 || reason.length > MAX_REASON_CHARS) {
      ctx.set.status = 400;
      return {
        success: false,
        error: `手放す理由（reason）を 1〜${MAX_REASON_CHARS} 文字で指定してください。`,
      };
    }

    const result = await releaseThemeSlotByOperator(prisma as unknown as PrismaClient, taskId, {
      reason,
      source,
    });
    if (!result.ok) {
      ctx.set.status = result.reason === 'not_found' || result.reason === 'not_in_slot' ? 404 : 409;
      return { success: false, error: result.reason };
    }
    return {
      success: true,
      released: true,
      themeId: result.themeId,
      kind: 'operator' as const,
      until: result.until,
    };
  },
);

export default themeSlotReleaseRoutes;
