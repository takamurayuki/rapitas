/**
 * Artifact Reuse Reconciler
 *
 * Fast-forwards a task's workflowStatus past phases whose artifacts
 * (research.md / plan.md) already exist on disk and are good enough quality
 * to reuse, so a stale/reset workflowStatus doesn't waste a redundant
 * research or plan pass before the next role is dispatched. Mirrors the
 * existing REACTIVE fast-forward in workflow-handlers-files.ts (which only
 * fires when a file save is rejected at draft status) but runs proactively,
 * right before role dispatch — see workflow-orchestrator.ts.
 *
 * Deliberately never touches verify.md: a stale verify.md must always be
 * re-validated against the CURRENT diff, never assumed reusable.
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { resolveWorkflowDir, readWorkflowFile } from './workflow-file-utils';
import { getTaskWorkflowDir } from './workflow-paths';
import { isReusableArtifact } from './phase-output-validator';
import { decisionsChangedSinceCheck } from './artifact-reuse-decisions';
import { recordTransition } from './transition-recorder';
import type { WorkflowStatus } from './workflow-types';

const log = createLogger('artifact-reuse-reconciler');

/**
 * Cause recorded when the requirement review rules the plan must change but
 * has no replan budget left (requirement-replan-commit's
 * REQUIREMENT_REPLAN_EXHAUSTED_CAUSE). Inlined to keep that module's import
 * graph out of this one.
 */
const REQUIREMENT_REPLAN_EXHAUSTED_CAUSE = 'requirement_replan_budget_exhausted';

/**
 * Whether the requirement review rejected the current plan.md: its
 * budget-exhausted verdict is newer than the plan's last write.
 *
 * NOTE: TempoRaid task 1347 (2026-11-23): verify found an AC-5 counterexample
 * that the approved plan itself allowed, the review ruled the plan must change
 * with no replan budget left, the task was blocked, the auto-retry reset it to
 * draft and this reconciler fast-forwarded it to plan_created on that same
 * plan — the failure was guaranteed to repeat. Read failures count as "not
 * rejected" so a DB hiccup never blocks a legitimate reuse.
 */
async function planRejectedByRequirementReview(taskId: number): Promise<boolean> {
  const verdict = await prisma.workflowTransition
    .findFirst({
      where: { taskId, cause: REQUIREMENT_REPLAN_EXHAUSTED_CAUSE },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    .catch(() => null);
  if (!verdict) return false;
  const plan = await prisma.workflowFile
    .findFirst({ where: { taskId, fileType: 'plan' }, select: { updatedAt: true } })
    .catch(() => null);
  return !!plan && plan.updatedAt.getTime() <= verdict.createdAt.getTime();
}

export interface ArtifactReconcileResult {
  /** The status to use for the rest of this dispatch (advanced or unchanged). */
  status: WorkflowStatus;
  /** True when workflowStatus was actually advanced (and persisted). */
  advanced: boolean;
}

/**
 * The status {@link reconcileStatusFromExistingArtifacts} would advance to,
 * without writing anything (task 1594: a manual execution needs the next role
 * before it creates its session).
 *
 * @param taskId - Task to inspect. / 対象タスク
 * @param currentStatus - Task's current workflowStatus. / 現在のワークフローステータス
 * @param includePlan - Whether this task's workflow mode has a plan phase. / このモードに計画フェーズがあるか
 * @param strictReads - 手動受付ではDB読取障害を伝播し、読み取り専用と誤判定しない。
 * @returns The predicted status, possibly unchanged. / 予測した状態
 */
export async function predictStatusFromExistingArtifacts(
  taskId: number,
  currentStatus: WorkflowStatus,
  includePlan: boolean,
  strictReads = false,
): Promise<WorkflowStatus> {
  if (currentStatus !== 'draft' && currentStatus !== 'research_done') {
    return currentStatus;
  }

  const resolved = strictReads
    ? await resolveWorkflowDir(taskId)
    : await resolveWorkflowDir(taskId).catch(() => null);
  if (!resolved) return currentStatus;

  // 共通の読取関数はDB障害を不存在へ変換し、旧ファイルをDBへ書き戻す。
  // 受付では同じ旧ファイルも書き戻さずに読み、読取障害は再確認判定へ届ける。
  const readArtifact = async (fileType: 'research' | 'plan') => {
    if (!strictReads) return readWorkflowFile(taskId, fileType).catch(() => null);
    const row = await prisma.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType } },
      select: { content: true },
    });
    if (row?.content != null) return row.content;
    const dir = getTaskWorkflowDir(resolved.categoryId, resolved.themeId, taskId);
    try {
      return await readFile(join(dir, `${fileType}.md`), 'utf-8');
    } catch (error) {
      // 不存在だけを通常の未作成として扱い、権限・I/O障害などは門へ伝える。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  let target: WorkflowStatus = currentStatus;

  if (target === 'draft') {
    const research = await readArtifact('research');
    const researchReusable = !!research && isReusableArtifact('research', research);
    if (!researchReusable) return currentStatus;
    target = 'research_done';
  }

  if (includePlan && target === 'research_done') {
    const plan = await readArtifact('plan');
    // A pending revision means a human rejected this exact plan.md; reusing it
    // fast-forwards past the planner and silently drops the instruction (task
    // 755, 2026-08-30: the jury failed the same unrevised plan a third time).
    const { getPendingPlanRevision } = await import('./workflow-plan-revision-context');
    const revisionPending = (await getPendingPlanRevision(taskId)) !== null;
    const planReusable =
      !revisionPending &&
      !!plan &&
      isReusableArtifact('plan', plan) &&
      !(await planRejectedByRequirementReview(taskId)) &&
      // A carve-out adds a decision after the check; that plan must be rewritten (task 1894).
      !(await decisionsChangedSinceCheck(taskId, plan));
    if (planReusable) target = 'plan_created';
  }

  return target;
}

/**
 * Checks research.md/plan.md against the task's current status and advances
 * workflowStatus to the furthest status their existing, reusable content
 * justifies. Only applies at `draft` and `research_done` — those are the
 * only statuses where a research/plan phase is still pending. Never advances
 * past `plan_created`: review/approval still governs from there, exactly as
 * it would for a freshly-produced plan.md.
 *
 * @param taskId - Task to reconcile. / 対象タスク
 * @param currentStatus - Task's current workflowStatus. / 現在のワークフローステータス
 * @param includePlan - Whether this task's workflow mode has a plan phase (false for lightweight). / このモードに計画フェーズがあるか
 * @returns The status to dispatch against, and whether it was advanced. / 表示ステータスと前進の有無
 */
export async function reconcileStatusFromExistingArtifacts(
  taskId: number,
  currentStatus: WorkflowStatus,
  includePlan: boolean,
): Promise<ArtifactReconcileResult> {
  const target = await predictStatusFromExistingArtifacts(taskId, currentStatus, includePlan);
  if (target === currentStatus) {
    return { status: currentStatus, advanced: false };
  }

  await prisma.task.update({
    where: { id: taskId },
    data: { workflowStatus: target, updatedAt: new Date() },
  });
  await recordTransition({
    taskId,
    fromStatus: currentStatus,
    toStatus: target,
    actor: 'system',
    cause: 'artifact_reuse_fastforward',
    phase: target === 'plan_created' ? 'plan' : 'research',
    metadata: { trigger: 'pre_dispatch_reconciliation' },
  }).catch(() => {});
  log.info(
    { taskId, from: currentStatus, to: target },
    '[ArtifactReuseReconciler] Fast-forwarded workflowStatus from existing reusable artifacts',
  );
  return { status: target, advanced: true };
}
