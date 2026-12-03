/**
 * Decision inbox: in-app PR approval (write side)
 *
 * Records a person's approval of one head of a protected-path PR (task 1742),
 * after re-reading the PR from GitHub. In the same transaction it resumes a
 * parked auto-merge and takes back the exhaustion handoff's exclusion; the
 * inbox's own exclusion is left to its sync. Who may call this is the route's
 * concern; applying the record is decision-inbox-pr-approval.ts.
 */
import { prisma as defaultPrisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import type { PrismaClient } from '../../generated/prisma-postgres';
import {
  APPROVAL_RESUMED_CAUSE,
  clearHandoffExclusion,
} from '../workflow/auto-merge-approval-resume';
import { hasAppApproval, PR_APPROVAL_CAPABILITY } from './decision-inbox-pr-approval';
import { findOpenPrCandidates } from './decision-inbox-pr-candidates';
import { hasStandingChangesRequest, matchProtectedPaths } from './decision-inbox-pr-state';
import { ghPrStateFetcher, requestDecisionInboxReconcile } from './decision-inbox-service';
import type { PrDecisionState, PrStateFetcher } from './decision-inbox-types';

type PrismaInstance = InstanceType<typeof PrismaClient>;

const logger = createLogger('decision-inbox-pr-approve');

/** What the person saw and approved. */
export interface ApproveInput {
  taskId: number;
  prNumber: number;
  repository: string;
  headSha: string;
}

/** Why an approval was not recorded. */
export type ApproveFailure =
  | 'not_candidate'
  | 'lookup_failed'
  | 'not_open'
  | 'no_protected_path'
  | 'head_changed'
  | 'changes_requested';

export type ApproveResult = { ok: true } | { ok: false; reason: ApproveFailure };

/** Collaborators (tests swap them). */
export interface ApproveDeps {
  db: PrismaInstance;
  fetchState: PrStateFetcher;
  requestReconcile: (reason: string) => void;
}

const productionDeps: ApproveDeps = {
  db: defaultPrisma,
  fetchState: ghPrStateFetcher,
  requestReconcile: requestDecisionInboxReconcile,
};

/** Causes after which there is no merge left to resume. */
const LANDED_CAUSES = ['auto_merged', 'pr_ci_completed'];

/**
 * Approve one head of a task's protected-path PR. Approving the same head again
 * succeeds without writing a second record or resume.
 *
 * @param input - The PR and head the person saw / 人が見たPRと先頭
 * @param deps - Collaborators (tests) / 依存
 * @returns ok, or why nothing was recorded / 記録できたか、できない理由
 * @throws When the database cannot be read or written (nothing is recorded) / DB失敗時
 */
export async function approveProtectedPr(
  input: ApproveInput,
  deps: ApproveDeps = productionDeps,
): Promise<ApproveResult> {
  const { db } = deps;
  const { taskId, prNumber, headSha } = input;
  const repository = input.repository.toLowerCase();
  const candidate = (await findOpenPrCandidates(db, taskId)).find(
    (c) => c.prNumber === prNumber && c.repository?.toLowerCase() === repository,
  );
  if (!candidate) return { ok: false, reason: 'not_candidate' };

  let state: PrDecisionState;
  try {
    state = await deps.fetchState(candidate);
  } catch (err) {
    logger.warn({ err, taskId, prNumber }, 'PR lookup failed — approval not recorded');
    return { ok: false, reason: 'lookup_failed' };
  }
  if (state.state !== 'OPEN') return { ok: false, reason: 'not_open' };
  if (matchProtectedPaths(state.files).length === 0) {
    return { ok: false, reason: 'no_protected_path' };
  }
  // A push after the screen was drawn: the person has not seen what would merge.
  if (state.headSha !== headSha) return { ok: false, reason: 'head_changed' };
  if (hasStandingChangesRequest(state)) return { ok: false, reason: 'changes_requested' };

  await db.$transaction(async (tx) => {
    // Same-value writes first: they take the Task row's write order, so two
    // clicks cannot both see "not recorded yet".
    for (const autoRunExcluded of [true, false]) {
      await tx.task.updateMany({
        where: { id: taskId, autoRunExcluded },
        data: { autoRunExcluded },
      });
    }
    const key = { taskId, prNumber, repository, headSha };
    if (!(await hasAppApproval(tx, key))) {
      await tx.assistantAction.create({
        data: {
          taskId,
          capabilityId: PR_APPROVAL_CAPABILITY,
          status: 'executed',
          resultJson: JSON.stringify({
            prNumber,
            repository,
            headSha,
            approvedAt: new Date().toISOString(),
          }),
        },
      });
      const landed = await tx.workflowTransition.findFirst({
        where: { taskId, cause: { in: LANDED_CAUSES } },
        select: { id: true },
      });
      if (!landed) {
        const task = await tx.task.findUnique({
          where: { id: taskId },
          select: { workflowStatus: true },
        });
        const status = task?.workflowStatus || 'unknown';
        await tx.workflowTransition.create({
          data: {
            taskId,
            fromStatus: status,
            toStatus: status,
            actor: 'user',
            cause: APPROVAL_RESUMED_CAUSE,
            phase: 'verify',
            metadata: JSON.stringify({ prNumber, headSha }),
          },
        });
      }
    }
    await clearHandoffExclusion(tx, taskId);
  });
  logger.info({ taskId, prNumber, headSha }, 'Protected-path PR approved in the app');
  deps.requestReconcile('app-pr-approval');
  return { ok: true };
}
