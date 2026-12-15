/**
 * Decision inbox: in-app PR approval (read side)
 *
 * A person cannot approve their own PR on GitHub, so rapitas keeps its own
 * approval of one head commit in `AssistantAction`. This module reads those
 * records and applies them on top of the PR decision rule. Writing them is
 * decision-inbox-pr-approve.ts; fetching the PR is elsewhere.
 */
import {
  hasStandingChangesRequest,
  protectedFilesAwaitingDecision,
} from './decision-inbox-pr-state';
import type { PrDecisionState } from './decision-inbox-types';

/**
 * `AssistantAction.capabilityId` of an approval. Deliberately not one of the
 * inbox's ownership marks: approving does not change who owns the exclusion.
 */
export const PR_APPROVAL_CAPABILITY = 'decision-inbox.pr-approval';

/** What an approval is bound to. */
export interface PrApprovalKey {
  taskId: number;
  prNumber: number;
  /** `owner/repo`; compared case-insensitively. Null never matches. */
  repository: string | null;
  headSha: string;
}

/** The slice of Prisma the reader uses; satisfied by a transaction too. */
export interface PrApprovalDb {
  assistantAction: {
    findMany(args: {
      where: { taskId: number; capabilityId: string; status: string };
      select: { resultJson: true };
    }): Promise<Array<{ resultJson: string | null }>>;
  };
}

/** Whether a person approved this head in the app. Throws when it cannot be read. */
export type AppApprovalReader = (key: PrApprovalKey) => Promise<boolean>;

function matches(resultJson: string | null, key: PrApprovalKey, repository: string): boolean {
  if (!resultJson) return false;
  try {
    const r = JSON.parse(resultJson) as {
      prNumber?: unknown;
      repository?: unknown;
      headSha?: unknown;
    } | null;
    return (
      r?.prNumber === key.prNumber &&
      typeof r.repository === 'string' &&
      r.repository.toLowerCase() === repository &&
      r.headSha === key.headSha
    );
  } catch {
    return false; // a record that cannot be parsed is not evidence of an approval
  }
}

/**
 * Whether an approval of exactly this task, PR, repository and head is recorded.
 *
 * @param db - Client or transaction / クライアント
 * @param key - What must match / 照合キー
 * @returns True when one matching record exists / 一致する記録があれば true
 * @throws When the records cannot be read / 記録を読めない場合
 */
export async function hasAppApproval(db: PrApprovalDb, key: PrApprovalKey): Promise<boolean> {
  const repository = key.repository?.toLowerCase();
  if (!repository || !key.headSha) return false;
  const rows = await db.assistantAction.findMany({
    where: { taskId: key.taskId, capabilityId: PR_APPROVAL_CAPABILITY, status: 'executed' },
    select: { resultJson: true },
  });
  return rows.some((row) => matches(row.resultJson, key, repository));
}

/**
 * The protected files still waiting on a person, counting an in-app approval
 * like a GitHub one. A GitHub approval of the head passes without reading the
 * record; a standing human CHANGES_REQUESTED outranks the app approval.
 *
 * @param state - The PR's current state / PRの現在の状態
 * @param pr - Which PR of which task / 対象PR
 * @param read - Approval record reader / 承認記録の読み取り
 * @returns Protected files awaiting a decision; [] when none / 判断待ちの保護パス
 * @throws Whatever `read` throws, so each caller picks how to hold / 読み取り失敗
 */
export async function protectedFilesStillAwaiting(
  state: PrDecisionState,
  pr: { taskId: number; prNumber: number; repository: string | null },
  read: AppApprovalReader,
): Promise<string[]> {
  const hit = protectedFilesAwaitingDecision(state);
  if (hit.length === 0) return hit;
  if (hasStandingChangesRequest(state) || !state.headSha || !pr.repository) return hit;
  const approved = await read({
    taskId: pr.taskId,
    prNumber: pr.prNumber,
    repository: pr.repository,
    headSha: state.headSha,
  });
  return approved ? [] : hit;
}

/** Whether plan auto-approve stands in for the person; throws when unreadable. */
export type AutoApproveReader = (taskId: number) => Promise<boolean>;

const readEffectiveAutoApprove: AutoApproveReader = async (taskId) => {
  // NOTE: Lazy: the policy pulls in Prisma, and most readers of this module never get here.
  const { resolveEffectiveAutoApprovePlan } = await import('../workflow/plan-auto-approve.policy');
  return resolveEffectiveAutoApprovePlan(taskId);
};

/**
 * The protected files that still wait for a person, counting plan auto-approve
 * as that person (2026-12-05 user decision), so the inbox agrees with the merge
 * guard. A standing CHANGES_REQUESTED or an unreadable setting keeps them waiting.
 *
 * @param state - The PR's current state / PRの現在の状態
 * @param pr - Which PR of which task / 対象PR
 * @param read - Approval record reader / 承認記録の読み取り
 * @param autoApproves - Auto-approve reader (tests) / 自動承認の設定の読み取り
 * @returns Protected files awaiting a person; [] when none / 人の判断待ちの保護パス
 * @throws Whatever `read` throws / 承認記録の読み取り失敗
 */
export async function protectedFilesAwaitingPerson(
  state: PrDecisionState,
  pr: { taskId: number; prNumber: number; repository: string | null },
  read: AppApprovalReader,
  autoApproves: AutoApproveReader = readEffectiveAutoApprove,
): Promise<string[]> {
  const hit = await protectedFilesStillAwaiting(state, pr, read);
  if (hit.length === 0 || hasStandingChangesRequest(state)) return hit;
  return (await autoApproves(pr.taskId).catch(() => false)) ? [] : hit;
}
