/**
 * Late-fail verify admission
 *
 * Decides whether a verify.md saved at verify_done is an explicit failure from
 * the verifier or the operator, and records its admission. Only this one
 * direction (pass → fail) is ever admitted. Not responsible for the bounce
 * (./transition.ts) or for holding the merge (services/workflow/late-fail-verify).
 *
 * NOTE: phase-output-validator is deliberately not imported here — guards.ts
 * loads this module and its tests replace that validator without these exports.
 */

import { prisma } from '../../../../../config';
import { ValidationError } from '../../../../../middleware/error-handler';
import { createLogger } from '../../../../../config/logger';
import { NOT_REVIEW_COST_ROW } from '../../../../../services/agents/review-cost-rows';
import { withTaskLifecycleLock } from '../../../../../services/workflow/task-lifecycle-lock';
import { LATE_FAIL_VERIFY_CAUSE } from '../../../../../services/workflow/late-fail-verify/state';
import { parseVerifyClaim } from '../../../../../services/workflow/verify-claim';
import { isNonRequiredOnlyFailure } from '../../../../../services/workflow/nonrequired-failure';
import { hasNonpassingVerifyVerdict } from '../../../../../services/workflow/nonpassing-verify-verdict';
import { isPublicationOnlyPartial } from '../../../../../services/workflow/publication-only-partial';
import {
  isDeclaredScopeReductionOnly,
  parseOutOfScopeCriteria,
} from '../../../../../services/workflow/plan-out-of-scope-criteria';
import { loadPlanContentForVerify } from '../../../../../services/workflow/plan-for-verify';
import { humanSourceLabel } from '../../../../../utils/common/human-source';

const log = createLogger('routes:workflow:handlers:files');

const VERIFIER_MODES = new Set(['workflow-verifier', 'workflow-auto_verifier']);
const IMPLEMENTER_MODE = 'workflow-implementer';
const LIVE_STATUSES = ['pending', 'running', 'waiting_for_input'];
const OPERATOR_SOURCES = { ui: 'ui', operator: 'operator' } as const;

/** What the handler knows about the save being judged. */
export interface LateFailRequest {
  body: unknown;
  sourceHeader: unknown;
}

/** Who was admitted, as recorded on the transition. */
export interface LateFailAdmission {
  actor: 'verifier' | 'system';
  source: string;
  /**
   * Workflow status the admission was judged at: `verify_done` after a pass,
   * or the status of a save still under review (task 1687). Default verify_done.
   */
  atStatus?: string;
}

/** The report text of either accepted body shape. */
function reportText(body: unknown): string {
  if (typeof body === 'string') return body;
  const content = (body as { content?: unknown } | null)?.content;
  return typeof content === 'string' ? content : '';
}

/** Whether the report itself states a failed verdict (format defects do not count). */
async function statesFailure(taskId: number, content: string): Promise<boolean> {
  // 保存処理と同じ見出し抽出を行い、破棄される旧レポートの判定を採用しない。
  const { sliceFromReportHeading } =
    await import('../../../../../services/workflow/workflow-file-utils');
  const report = sliceFromReportHeading(content, 'verify');
  // Quoted repair feedback is the previous round's verdict, not this report's.
  const own = report.replace(
    /<!--\s*repair-feedback:start\s*-->[\s\S]*?<!--\s*repair-feedback:end\s*-->/gi,
    '',
  );
  const claim = parseVerifyClaim(own);
  if (claim.kind === 'ok' && claim.claim.overall === 'failure') {
    // Same exemption as the save gate, or a late save would bounce what the gate passes.
    const { loadMeasuredVerification } =
      await import('../../../../../services/workflow/verify-claim-loader');
    return !isNonRequiredOnlyFailure(own, await loadMeasuredVerification(taskId, own));
  }
  if (!hasNonpassingVerifyVerdict(own) || isPublicationOnlyPartial(own)) return false;
  const declared = parseOutOfScopeCriteria(await loadPlanContentForVerify(taskId));
  return !isDeclaredScopeReductionOnly(own, declared);
}

/**
 * The saver: the operator by header, else a verifier run that is live now with
 * no implementer (or run of unknown role) live beside it.
 *
 * NOTE: the run check is an inference — another process can PUT while the
 * verifier runs — which is acceptable only because a failure is all it admits.
 */
async function identifySaver(
  taskId: number,
  sourceHeader: unknown,
): Promise<LateFailAdmission | null> {
  const operator = humanSourceLabel(sourceHeader, OPERATOR_SOURCES);
  if (operator) return { actor: 'system', source: operator };
  const live = await prisma.agentExecution.findMany({
    where: {
      ...NOT_REVIEW_COST_ROW,
      status: { in: LIVE_STATUSES },
      session: { config: { taskId } },
    },
    select: { session: { select: { mode: true } } },
  });
  const modes = live.map((run) => run.session?.mode ?? '');
  if (modes.some((m) => !m.startsWith('workflow-') || m === IMPLEMENTER_MODE)) return null;
  const verifier = modes.find((m) => VERIFIER_MODES.has(m));
  return verifier ? { actor: 'verifier', source: verifier } : null;
}

/**
 * Judge a verify.md saved while the task is at verify_done.
 *
 * @param taskId - Task being saved to / 対象タスク
 * @param request - Raw body and source header / 本文と発行元ヘッダー
 * @returns The admission, or null to treat the save as before (also when a read fails) / 受け付けないなら null
 */
export async function judgeLateFailVerify(
  taskId: number,
  request: LateFailRequest,
): Promise<LateFailAdmission | null> {
  try {
    if (!(await statesFailure(taskId, reportText(request.body)))) return null;
    return await identifySaver(taskId, request.sourceHeader);
  } catch (err) {
    // The right to overwrite a pass is granted only on records that were read.
    log.warn({ err, taskId }, '[Workflow] Late-fail verify judgement unavailable — not admitting');
    return null;
  }
}

/**
 * Record the admission and bump the task version in one transaction, so the
 * merge hold exists before the report is written and an in-flight completion
 * receipt becomes stale.
 *
 * @param taskId - Task being saved to / 対象タスク
 * @param admission - Who was admitted / 受け付けた保存元
 * @throws {ValidationError} When the task is no longer at the admitted status
 */
export async function recordLateFailVerify(
  taskId: number,
  admission: LateFailAdmission,
): Promise<void> {
  await withTaskLifecycleLock(taskId, () =>
    prisma.$transaction(async (tx) => {
      const task = await tx.task.findUnique({ where: { id: taskId }, select: { updatedAt: true } });
      const atStatus = admission.atStatus ?? 'verify_done';
      const changed = task
        ? await tx.task.updateMany({
            where: { id: taskId, workflowStatus: atStatus },
            data: { updatedAt: new Date(Math.max(Date.now(), task.updatedAt.getTime() + 1)) },
          })
        : { count: 0 };
      if (changed.count !== 1) {
        throw new ValidationError(
          `verify.md は保存できません。タスクは ${atStatus} を抜けています（完了済みの可能性があります）。`,
        );
      }
      await tx.workflowTransition.create({
        data: {
          taskId,
          fromStatus: atStatus,
          toStatus: atStatus,
          actor: admission.actor,
          cause: LATE_FAIL_VERIFY_CAUSE,
          phase: 'verify',
          metadata: JSON.stringify({ source: admission.source }),
        },
      });
    }),
  );
}
