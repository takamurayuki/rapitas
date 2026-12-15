/**
 * conflict-pr-precheck
 *
 * Before a phase starts, settles an auto-filed conflict-resolution task whose
 * PR GitHub already merged (task done) or closed without merging (task
 * cancelled), so no agent runs for it.
 * Not responsible for zero-diff completion at verify time, and never mutates
 * anything on GitHub.
 */
import { existsSync } from 'node:fs';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { completeWithRecord } from '../notes/deliverables/deliverable-completion';
import { readAuthoritativeMergeState } from '../agents/orchestrator/git-operations/pr/pr-merge-ops';
import { ownerRepoFromGitRemote } from '../github/git-exec';
import { parseOwnerRepo, toOwnerRepoString } from '../github/owner-repo';
import { zeroDiffPrNumber } from './zero-diff-pr-completion';
import type { WorkflowAdvanceResult, WorkflowStatus } from './workflow-types';

const log = createLogger('workflow:conflict-pr-precheck');

// Only states from which a phase actually starts; approval/question waits and
// verified tasks have their own completion paths.
const STARTABLE: ReadonlySet<WorkflowStatus> = new Set([
  'draft',
  'research_done',
  'plan_approved',
  'in_progress',
]);
const UNTOUCHABLE_TASK_STATUS: ReadonlySet<string> = new Set(['done', 'cancelled', 'blocked']);

/** Task fields the precheck reads. / 事前確認が読むタスクの項目 */
export interface ConflictPrTask {
  id: number;
  title: string;
  githubPrId: number | null;
  status: string;
  workflowStatus: string | null;
  workingDirectory: string | null;
  theme: { repositoryUrl: string | null; workingDirectory: string | null } | null;
}

const defaults = {
  db: prisma,
  readMergeState: readAuthoritativeMergeState,
  readRemoteRepo: ownerRepoFromGitRemote,
  directoryExists: existsSync as (path: string) => boolean,
  complete: completeWithRecord,
};

/** Replaceable I/O of the precheck. / 差し替え可能な依存 */
export type ConflictPrPrecheckDeps = typeof defaults;

type Settled = { state: 'MERGED' | 'CLOSED'; repository: string; mergedAt: string | null };

/**
 * Read the PR and return it only when GitHub reports it merged or closed.
 * The repository must be known: PR numbers collide across repositories.
 */
async function readSettledPr(
  task: ConflictPrTask,
  prNumber: number,
  deps: ConflictPrPrecheckDeps,
): Promise<Settled | null> {
  const directory = [task.workingDirectory, task.theme?.workingDirectory].find(
    (path): path is string => !!path && deps.directoryExists(path),
  );
  const url = task.theme?.repositoryUrl?.trim();
  // An unparseable URL must not fall back to a remote that may be another repo.
  const repo = url ? parseOwnerRepo(url) : directory ? await deps.readRemoteRepo(directory) : null;
  if (!repo) return null;
  const repository = `github.com/${toOwnerRepoString(repo)}`;

  // With --repo given, the cwd no longer selects the repository.
  const remote = await deps.readMergeState(directory ?? process.cwd(), prNumber, repository);
  if (!remote || remote.number !== prNumber) return null;
  const { state, mergedAt } = remote;
  if (state === 'MERGED' && mergedAt !== null && Number.isFinite(Date.parse(mergedAt)))
    return { state, repository, mergedAt };
  if (state === 'CLOSED' && mergedAt === null) return { state, repository, mergedAt };
  return null;
}

/**
 * Settle a conflict-resolution task whose PR no longer needs resolving.
 *
 * @param task - Task row as loaded for the phase start. / フェーズ開始時に読んだタスク行
 * @param currentStatus - Narrowed workflow status. / 正規化済みの workflowStatus
 * @param deps - Replaceable I/O. / 差し替え可能な依存
 * @returns The phase result when the phase must not start, or null to proceed as before. / 実行しない場合の結果、従来どおり進むなら null
 * @throws {Error} When the completion or cancellation write fails. / 完了・中止の書き込みに失敗した場合
 */
export async function closeSettledConflictPrTask(
  task: ConflictPrTask,
  currentStatus: WorkflowStatus,
  deps: ConflictPrPrecheckDeps = defaults,
): Promise<WorkflowAdvanceResult | null> {
  const { id, title, githubPrId, status, workflowStatus } = task;
  if (githubPrId == null || UNTOUCHABLE_TASK_STATUS.has(status) || !STARTABLE.has(currentStatus))
    return null;

  let settled: Settled | null;
  try {
    // The title alone is a prefix match; githubPrId must name the same PR.
    if ((await zeroDiffPrNumber(title)) !== githubPrId) return null;
    settled = await readSettledPr(task, githubPrId, deps);
  } catch (err) {
    log.warn(
      { err, taskId: id, prNumber: githubPrId },
      'PR state check failed — running as before',
    );
    return null;
  }
  if (!settled) return null;

  const merged = settled.state === 'MERGED';
  const reason = merged ? '相手の PR がマージ済み' : '相手の PR が close 済み（未マージ）';
  // Only the row that was judged may be written; a newer state wins.
  const where = { id, title, githubPrId, status, workflowStatus };
  const transition = {
    taskId: id,
    fromStatus: workflowStatus ?? currentStatus,
    toStatus: merged ? 'completed' : (workflowStatus ?? currentStatus),
    actor: 'system',
    cause: merged ? 'conflict_pr_merged' : 'conflict_pr_closed',
    metadata: JSON.stringify({
      reason,
      prNumber: githubPrId,
      repository: settled.repository,
      mergedAt: settled.mergedAt,
      previousTaskStatus: status,
    }),
  };

  // NOTE: The transition row is written in the same transaction (not through
  // recordTransition, which swallows failures) so the reason is never lost.
  const written = merged
    ? await deps.complete(deps.db as never, id, 'recovery', async (tx, at) => {
        const updated = await tx.task.updateMany({
          where,
          data: { status: 'done', workflowStatus: 'completed', completedAt: at, updatedAt: at },
        });
        if (updated.count > 0) await tx.workflowTransition.create({ data: transition });
        return updated;
      })
    : await deps.db.$transaction(async (tx) => {
        // completedAt stays unset: completion counts are based on it.
        const updated = await tx.task.updateMany({
          where,
          data: { status: 'cancelled', updatedAt: new Date() },
        });
        if (updated.count > 0) await tx.workflowTransition.create({ data: transition });
        return updated.count > 0;
      });

  // The row changed meanwhile: re-queue so the next start judges the new state.
  if (!written) return { success: true, skipped: true, role: 'researcher', status: currentStatus };

  log.info({ taskId: id, prNumber: githubPrId, cause: transition.cause }, reason);
  // role 'researcher': 'implementer' would enter the runner's CI-repair branch.
  return merged
    ? {
        success: true,
        role: 'researcher',
        status: 'completed',
        output: `${reason}のため、実行せず完了しました: PR #${githubPrId}`,
      }
    : {
        success: false,
        role: 'researcher',
        status: currentStatus,
        error: `${reason}のため中止しました: PR #${githubPrId}`,
      };
}
