/**
 * approval-wait-since
 *
 * The definitions shared by the approval-wait list (awaiting-approval-lookup.ts) and the task
 * card (services/task/approval-wait-status.ts), so the two cannot disagree. Pure; reads no DB.
 * Imports only parked-mark so any reader can use it.
 */
import { parseParkResult } from './auto-run/parallel/parked-mark';

// NOTE: mirror PLAN_GROWTH_HOLD_CAUSE (plan-growth-gate.ts) and PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE
// (forbidden-change-plan-hold.ts). Not imported: those modules pull in heavy dependencies. The
// test pins the equality.
export const GROWTH_HOLD_CAUSE = 'plan_growth_hold';
export const FORBIDDEN_CHANGE_HOLD_CAUSE = 'plan_forbidden_change_hold';

/** The fields of a queue item that say whether it is an approval wait. */
export interface ApprovalWaitItem {
  status: string;
  result: string | null;
  updatedAt: Date;
}

/**
 * When the approval wait on a task's newest open queue item began.
 *
 * @param item - Newest open queue item of the task, if any / 最新の未完了項目
 * @returns ISO time, or null when the item is not an approval wait / 待ち開始時刻（承認待ちでなければ null）
 */
export function approvalWaitSince(item: ApprovalWaitItem | undefined): string | null {
  if (item?.status === 'waiting_approval') return item.updatedAt.toISOString();
  if (item?.status !== 'queued') return null;
  const mark = parseParkResult(item.result);
  return mark?.kind === 'approval' ? mark.since : null;
}
