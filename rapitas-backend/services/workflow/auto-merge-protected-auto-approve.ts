/**
 * auto-merge-protected-auto-approve
 *
 * Decides whether plan auto-approve also stands in for a person's approval of a
 * protected-path PR at merge time. The user chose this on 2026-12-05: with
 * auto-approve on, protected-path work should flow like any other task. Not
 * responsible for the protected-path detection or the merge itself
 * (auto-merge-task-guard.ts).
 */
import { resolveEffectiveAutoApprovePlan } from './plan-auto-approve.policy';
import { hasStandingChangesRequest } from '../supervision/decision-inbox-pr-state';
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

/**
 * Whether a protected-path PR may merge without a person's approval. A
 * person's standing CHANGES_REQUESTED always holds it, and a setting that cannot
 * be read holds it too — a merge cannot be undone.
 *
 * @param state - The PR's current review state / PRの現在のレビュー状態
 * @param taskId - Task whose PR is about to merge / マージ対象のタスク
 * @param read - Setting reader (tests); omitted = {@link autoApprovesProtectedPr} / 設定の読み取り
 * @returns True when auto-approve stands in for the person / 人の承認を代替できるか
 */
export async function protectedAutoApproved(
  state: PrDecisionState,
  taskId: number,
  read: (taskId: number) => Promise<boolean> = autoApprovesProtectedPr,
): Promise<boolean> {
  if (hasStandingChangesRequest(state)) return false;
  return read(taskId).catch(() => false);
}
