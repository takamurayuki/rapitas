/**
 * auto-merge-protected-auto-approve
 *
 * Decides whether plan auto-approve also stands in for a person's approval of a
 * protected-path PR at merge time. The user chose this on 2026-12-05: with
 * auto-approve on, protected-path work should flow like any other task. Each
 * merge it lets through is kept as a record-only transition, so a check that
 * was weakened later can be traced to its task, PR, head and files. Not
 * responsible for the protected-path detection or the merge itself
 * (auto-merge-task-guard.ts).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { resolveEffectiveAutoApprovePlan } from './plan-auto-approve.policy';
import { PROTECTED_AUTO_APPROVED_CAUSE } from './record-only-causes';
import { recordTransition } from './transition-recorder';
import { readHoldStatus } from './auto-merge-steps/hold-status';
import { hasStandingChangesRequest } from '../supervision/decision-inbox-pr-state';
import {
  protectedFilesStillAwaiting,
  type AppApprovalReader,
} from '../supervision/decision-inbox-pr-approval';
import type { PrDecisionState } from '../supervision/decision-inbox-types';

/**
 * Whether this task's effective auto-approve setting is on. Uses the same rule
 * as plan approval, so a task whose plan was held for a person (schema change,
 * protected glob, manual rejection) still needs a person at merge too.
 *
 * @param taskId - Task whose PR is about to merge / マージ対象のタスク
 * @returns True when auto-approve is effective / 自動承認が有効か
 * @throws When the setting cannot be read / 設定を読めない場合
 */
export async function autoApprovesProtectedPr(taskId: number): Promise<boolean> {
  return resolveEffectiveAutoApprovePlan(taskId);
}

const log = createLogger('workflow:auto-merge-protected-auto-approve');

/** The PR about to merge and the protected files it touches. */
export interface ProtectedMergeTarget {
  taskId: number;
  prNumber: number;
  repository: string;
  files: string[];
}

/**
 * Whether a protected-path PR may merge without a person's approval, recording
 * the approval once per head when it may. A person's standing CHANGES_REQUESTED
 * always holds it, and a setting that cannot be read holds it too — a merge
 * cannot be undone.
 *
 * @param state - The PR's current review state / PRの現在のレビュー状態
 * @param target - Task, PR and protected files / 対象のタスク・PR・保護パス
 * @param read - Setting reader (tests); omitted = {@link autoApprovesProtectedPr} / 設定の読み取り
 * @returns True when auto-approve stands in for the person / 人の承認を代替できるか
 */
export async function protectedAutoApproved(
  state: PrDecisionState,
  target: ProtectedMergeTarget,
  read: (taskId: number) => Promise<boolean> = autoApprovesProtectedPr,
): Promise<boolean> {
  if (hasStandingChangesRequest(state) || !state.headSha) return false;
  if (!(await read(target.taskId).catch(() => false))) return false;
  await recordOnce(target, state.headSha);
  return true;
}

// NOTE: A failed write does not hold the merge: the record is history, not a gate.
async function recordOnce(target: ProtectedMergeTarget, headSha: string): Promise<void> {
  const { taskId, prNumber, repository, files } = target;
  const metadata = { prNumber, repository, headSha, files };
  try {
    const seen = await prisma.workflowTransition.findFirst({
      where: {
        taskId,
        cause: PROTECTED_AUTO_APPROVED_CAUSE,
        metadata: { contains: `"headSha":"${headSha}"` },
      },
      select: { id: true },
    });
    if (seen) return;
    const status = await readHoldStatus(taskId);
    await recordTransition({
      taskId,
      fromStatus: status,
      toStatus: status,
      actor: 'system',
      cause: PROTECTED_AUTO_APPROVED_CAUSE,
      phase: 'verify',
      metadata,
    });
  } catch (err) {
    log.warn({ err, taskId, prNumber }, '[auto-merge] could not record the auto-approval');
  }
}

/**
 * Whether a PR must still wait for a person: it touches protected paths that no
 * person approved, and auto-approve does not stand in (2026-12-05 user decision).
 *
 * @param state - The PR's current state / PRの現在の状態
 * @param pr - Task, PR number and repository / 対象のタスクとPR
 * @param readApproval - In-app approval reader / アプリ内承認の読み取り
 * @param readAutoApprove - Setting reader (tests) / 自動承認の設定の読み取り
 * @returns True when the merge must wait / マージを待たせるなら true
 * @throws When the approval records cannot be read; the caller holds / 承認記録を読めない場合
 */
export async function protectedPrHeld(
  state: PrDecisionState,
  pr: { taskId: number; prNumber: number; repository: string },
  readApproval: AppApprovalReader,
  readAutoApprove?: (taskId: number) => Promise<boolean>,
): Promise<boolean> {
  const files = await protectedFilesStillAwaiting(state, pr, readApproval);
  if (files.length === 0) return false;
  return !(await protectedAutoApproved(state, { ...pr, files }, readAutoApprove));
}
