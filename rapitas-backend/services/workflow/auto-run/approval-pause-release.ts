/**
 * approval-pause-release
 *
 * One decision: an approval pause that NO automatic path can ever lift must
 * not keep holding the theme's concurrency slot. Decides when to release it,
 * and performs the release.
 *
 * Why this exists. `processPausedThemesImpl` has exactly two exits from
 * `paused_approval`: the plan becomes approved, or the queue item leaves
 * `waiting_approval` and a `queued` item reappears. Neither can ever fire for a
 * plan parked by `forbidden-change-plan-hold`, which deliberately keeps the
 * task at `plan_created` until a human overrides it — so the theme waits
 * forever. The paused path also never reads `Task.autoRunExcluded`, so an
 * operator who takes the task out of selection has no way to free the slot
 * either. `self-incident-watch-gates` meanwhile skips `paused_approval` on the
 * premise that "it is auto-resumed": both sides assume the other one covers
 * this, which is the same mistake as the `verify_done` hang-backstop exemption
 * fixed for task 1267.
 *
 * Measured on theme 1 (2026-10-15): task 1259 reached `plan_created` at
 * 00:47:46 with a `plan_forbidden_change_hold` for
 * `rapitas-backend/prisma/schema/workflow.prisma`. The theme sat at
 * `paused_approval` through a backend restart; `{action:'start'}` refreshed
 * `startedAt` but left `status` paused, and `PATCH /tasks/1259
 * {autoRunExcluded:true}` dropped `remainingCount` 7 -> 6 while still leaving
 * the theme pinned to 1259 seven minutes later. Four runnable bug/security
 * tasks (#1262, #1263, #1265, #1269) waited behind it.
 *
 * NOT responsible for approving or rejecting a plan, for notifying the human
 * (`plan-auto-approve` already sends `auto_run_awaiting_approval` when it
 * withholds approval), or for completing the task: the release leaves
 * `status`, `workflowStatus` and plan.md untouched so the ordinary selection
 * path resumes the task once a human overrides the hold.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { recordTransition } from '../transition-recorder';
import { logCycleEvent } from '../../observability';
import { isTaskPlanApproved } from '../plan-approval-queue-sync';
import { resolveForbiddenChangePlanHold } from '../forbidden-change-plan-hold';
import { isManualPlanApprovalHeld } from '../plan-auto-approve';
import { isAutoResumablePauseStatus, narrowAutoRunStatus } from './theme-auto-run-types';
import { releaseThemeSlot } from './parallel/theme-active-set';
import { isExcludedByOperator } from '../question-timeout/question-hold-record';
import type { ApprovalParkHooks } from './auto-run-release-awaiting-approval';

const log = createLogger('workflow:approval-pause-release');

/** Transition cause recorded when an approval pause is released. */
export const APPROVAL_PAUSE_RELEASE_CAUSE = 'approval_pause_released';

/** Why the pause is released. */
export type ApprovalPauseReleaseReason =
  | 'operator_excluded'
  | 'forbidden_change_hold'
  | 'plan_rejected'
  | 'approval_wait';

/** Everything the decision needs, so it stays pure and directly testable. */
export interface ApprovalPauseFacts {
  /** The theme's current auto-run status. / テーマの現在の自動実行ステータス */
  pauseStatus: string;
  /** Whether the current task's plan is already approved. / 計画が既に承認済みか */
  planApproved: boolean;
  /** Whether the operator took the task out of selection. / 運用者が選定除外したか */
  autoRunExcluded: boolean;
  /** Whether a human-only forbidden change holds the plan. / 禁止変更の人間承認待ちか */
  forbiddenChangeHeld: boolean;
  /** Whether a human rejected the plan. / 人間が計画を却下したか */
  manualRejectionHeld: boolean;
  /** Whether the task is still at plan_created. / 計画の承認待ちの状態か */
  planCreated: boolean;
  /** Whether an agent for the task is in flight (or unknown). / 実行中のエージェントがあるか */
  inFlight: boolean;
}

/** The release to perform, or null to keep waiting. */
export interface ApprovalPauseRelease {
  /** Why the pause is released. / 解放理由 */
  reason: ApprovalPauseReleaseReason;
  /**
   * Whether the release parks the item with an `approval` mark (task 1736) instead of
   * cancelling it. A parked item returns to selection by itself once a human decides.
   * / 待機印で解放するか（false は項目を取り消す従来の解放）
   */
  park: boolean;
}

/**
 * Decide whether this approval pause may be released.
 *
 * @param facts - Observed state of the theme and its current task. / 観測した状態
 * @returns The release to perform, or null to keep waiting. / 解放内容、無ければ null
 */
export function decideApprovalPauseRelease(facts: ApprovalPauseFacts): ApprovalPauseRelease | null {
  // task 883: an explicit user pause and the reason-unknown legacy pause must
  // never be lifted by a polling safety net.
  if (!isAutoResumablePauseStatus(narrowAutoRunStatus(facts.pauseStatus))) return null;
  // The existing resume path owns an approved plan; releasing here would race it.
  if (facts.planApproved) return null;
  // The operator already said "do not select this task", so nothing will be
  // re-picked: cancel the item as before.
  if (facts.autoRunExcluded) return { reason: 'operator_excluded', park: false };
  // Only a plan still waiting with no live agent may be parked; anything else keeps the pause.
  if (!facts.planCreated || facts.inFlight) return null;
  // NOTE: Task 1736 replaced the forbidden-change exclusion (autoRunExcluded=true) with an
  // approval park — the exclusion was never undone on approval, so the task never resumed. A
  // rejected plan is parked too (decision d1): it waits without a slot until it is revised.
  if (facts.forbiddenChangeHeld) return { reason: 'forbidden_change_hold', park: true };
  if (facts.manualRejectionHeld) return { reason: 'plan_rejected', park: true };
  return { reason: 'approval_wait', park: true };
}

async function readInFlight(taskId: number, prisma: PrismaClient): Promise<boolean> {
  const rows = await prisma.agentExecution.findMany({
    where: {
      status: { in: ['running', 'pending', 'waiting_for_input'] },
      session: { config: { taskId } },
    },
    select: { id: true },
    take: 1,
  });
  return rows.length > 0;
}

/**
 * Gather the facts for a paused theme's current task.
 *
 * Fails CLOSED on a read error: the fields default to "no release", so a
 * transient database problem leaves the pause exactly as it was rather than
 * freeing a slot on missing information.
 *
 * @param taskId - The theme's current task. / テーマの現在タスク
 * @param pauseStatus - The theme's auto-run status. / テーマの自動実行ステータス
 * @param prisma - Prisma client. / Prismaクライアント
 * @returns Observed facts for the decision. / 判定用の観測結果
 */
export async function resolveApprovalPauseFacts(
  taskId: number,
  pauseStatus: string,
  prisma: PrismaClient,
): Promise<ApprovalPauseFacts> {
  const [planApproved, task, forbiddenHold, manualRejectionHeld, inFlight] = await Promise.all([
    isTaskPlanApproved(taskId, prisma).catch(() => true),
    prisma.task
      .findUnique({
        where: { id: taskId },
        select: { autoRunExcluded: true, workflowStatus: true },
      })
      .catch(() => null),
    resolveForbiddenChangePlanHold(taskId).catch(() => null),
    isManualPlanApprovalHeld(taskId).catch(() => true),
    readInFlight(taskId, prisma).catch(() => true),
  ]);
  return {
    pauseStatus,
    planApproved,
    // A question hold alone is not the operator's "do not select" (task 1654).
    autoRunExcluded: await isExcludedByOperator(prisma, taskId, !!task?.autoRunExcluded),
    forbiddenChangeHeld: !!forbiddenHold,
    manualRejectionHeld,
    planCreated: task?.workflowStatus === 'plan_created',
    inFlight,
  };
}

/**
 * Release the slot. A `park` release parks the item with an `approval` mark and gives the slot
 * back (the theme runs again); otherwise the lingering approval-wait item is cancelled, the
 * task unpinned and the theme set running again.
 *
 * The theme update is a compare-and-set on `status` + `currentTaskId`, so a
 * theme that moved on between the decision and the write is left alone.
 *
 * @param themeId - Theme holding the pause. / 保留中のテーマ
 * @param taskId - Task the theme is pinned to. / 固定されているタスク
 * @param release - The decided release. / 決定した解放内容
 * @param prisma - Prisma client. / Prismaクライアント
 * @param hooks - Test seams for the park path. / テスト用の注入点
 * @returns True when this call performed the release. / 実際に解放したか
 */
export async function releaseApprovalPause(
  themeId: number,
  taskId: number,
  release: ApprovalPauseRelease,
  prisma: PrismaClient,
  hooks: ApprovalParkHooks = {},
): Promise<boolean> {
  if (release.park) {
    // Dynamic import: the park module reaches auto-run-lifecycle, which imports this module.
    const { parkApprovalWait } = await import('./auto-run-release-awaiting-approval');
    const outcome = await parkApprovalWait(
      prisma,
      { themeId, taskId, expectedThemeStatus: 'paused_approval' },
      hooks,
    );
    if (outcome !== 'released') return false;
    await recordReleased(themeId, taskId, release);
    return true;
  }

  const freed = await releaseThemeSlot(
    prisma,
    themeId,
    taskId,
    'released',
    undefined,
    true,
    'paused_approval',
  );
  if (freed === 'not_member') return false;

  await prisma.workflowQueueItem
    .updateMany({
      where: { taskId, status: 'waiting_approval' },
      data: {
        status: 'cancelled',
        completedAt: new Date(),
        errorMessage: `Approval pause released: ${release.reason}`,
      },
    })
    .catch((err) => {
      // The slot is already free; a stale item only affects reporting, and the
      // stale-item sweep collects it.
      log.warn({ err, taskId }, '[approval-pause-release] queue item cancel failed');
    });

  await recordReleased(themeId, taskId, release);
  return true;
}

async function recordReleased(
  themeId: number,
  taskId: number,
  release: ApprovalPauseRelease,
): Promise<void> {
  await recordTransition({
    taskId,
    fromStatus: 'plan_created',
    toStatus: 'plan_created',
    actor: 'system',
    cause: APPROVAL_PAUSE_RELEASE_CAUSE,
    phase: 'plan',
    metadata: { themeId, reason: release.reason, parked: release.park },
  }).catch(() => {});
  logCycleEvent('theme.approval_pause_released', {
    theme: themeId,
    task: taskId,
    reason: release.reason,
  });
  log.info(
    { themeId, taskId, reason: release.reason, parked: release.park },
    '[approval-pause-release] released the theme slot held by a plan awaiting a human',
  );
}
