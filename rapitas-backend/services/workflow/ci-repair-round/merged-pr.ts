/**
 * ci-repair-round / merged-pr
 *
 * Hands a CI-repair round whose PR GitHub already merged over to the merge hold,
 * so the existing merged-task recovery completes it instead of the publication
 * blocking on the deleted branch (task 1863). Not responsible for completing the
 * task (auto-merge-recovery) or for retrying an interrupted hand-over
 * (merged-pr-sweep).
 *
 * NOTE: Heavy dependencies are imported inside the functions — the publication
 * and the recovery load this module, and many tests mock those modules narrowly.
 */
import { existsSync } from 'node:fs';
import { createLogger } from '../../../config/logger';

const log = createLogger('workflow:ci-repair-merged-pr');

/** Record that GitHub merged the PR while its CI-repair round was open. */
export const CI_REPAIR_PR_MERGED_CAUSE = 'ci_repair_pr_merged';

/** `incomplete`: merged, but a step failed — never block, the watcher retries. */
export type MergedSettleResult = 'not_merged' | 'handed_off' | 'incomplete';

interface MergedPr {
  prNumber: number;
  mergedAt: string;
  integrationId: number;
  workflowStatus: string | null;
  workingDirectory: string | null;
}

/**
 * The task's PR when GitHub itself reports it merged, with the same conditions
 * as the merged-task recovery: this repository, this task's PR, same base.
 */
async function readMergedPr(taskId: number): Promise<MergedPr | null> {
  try {
    const [{ prisma }, link, ops, recovery] = await Promise.all([
      import('../../../config/database'),
      import('../../github/pr-link'),
      import('../../agents/orchestrator/git-operations/pr/pr-merge-ops'),
      import('../auto-merge-recovery'),
    ]);
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        title: true,
        githubPrId: true,
        workflowStatus: true,
        workingDirectory: true,
        theme: { select: { repositoryUrl: true, workingDirectory: true } },
      },
    });
    const prNumber = task?.githubPrId;
    if (!task || prNumber == null) return null;
    const cwd = [task.workingDirectory, task.theme?.workingDirectory, process.cwd()].find(
      (d): d is string => !!d && existsSync(d),
    );
    if (!cwd) return null;
    const integrationId = await link.resolveIntegrationId(
      prisma,
      task.theme?.repositoryUrl ?? null,
      task.workingDirectory ?? task.theme?.workingDirectory ?? null,
    );
    if (integrationId == null) return null;
    const pr = await prisma.gitHubPullRequest.findFirst({
      where: { integrationId, prNumber },
      select: {
        baseBranch: true,
        linkedTaskId: true,
        integration: { select: { ownerName: true, repositoryName: true } },
      },
    });
    if (!pr?.baseBranch || !pr.integration?.ownerName || !pr.integration.repositoryName)
      return null;
    if (pr.linkedTaskId !== taskId && !recovery.isConflictResolutionTaskFor(prNumber, task.title)) {
      return null;
    }
    const remote = await ops.readAuthoritativeMergeState(
      cwd,
      prNumber,
      `${pr.integration.ownerName}/${pr.integration.repositoryName}`,
    );
    if (
      remote?.number !== prNumber ||
      remote.state !== 'MERGED' ||
      remote.baseRefName !== pr.baseBranch ||
      typeof remote.mergedAt !== 'string' ||
      !Number.isFinite(Date.parse(remote.mergedAt))
    ) {
      return null;
    }
    return {
      prNumber,
      mergedAt: remote.mergedAt,
      integrationId,
      workflowStatus: task.workflowStatus,
      workingDirectory: task.workingDirectory,
    };
  } catch (err) {
    log.warn({ err, taskId }, '[ci-repair-merged] could not read whether the PR is merged');
    return null;
  }
}

/**
 * Whether this task's merge of `prNumber` during a CI-repair round is on record.
 *
 * @param taskId - Task id / タスクID
 * @param prNumber - PR the task records / タスクが記録した PR 番号
 * @returns True when recorded / 記録があれば true
 * @throws When the transition log cannot be read / 読めない場合
 */
export async function hasCiRepairMergeRecord(taskId: number, prNumber: number): Promise<boolean> {
  const { prisma } = await import('../../../config/database');
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId, cause: CI_REPAIR_PR_MERGED_CAUSE },
    select: { metadata: true },
  });
  return rows.some((r) => {
    try {
      return (JSON.parse(r.metadata ?? '{}') as { prNumber?: unknown }).prNumber === prNumber;
    } catch {
      return false;
    }
  });
}

/** Uncommitted files the merged PR cannot contain; null when unreadable. */
async function countUnpublished(taskId: number): Promise<number | null> {
  try {
    const [{ prisma }, { listWorkingTreeChanges }] = await Promise.all([
      import('../../../config/database'),
      import('./presave-checks'),
    ]);
    const session = await prisma.agentSession.findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { lastActivityAt: 'desc' },
      select: { worktreePath: true },
    });
    const cwd = session?.worktreePath;
    if (!cwd || !existsSync(cwd)) return null;
    return (await listWorkingTreeChanges(cwd))?.length ?? null;
  } catch {
    return null;
  }
}

/** Steps 1–5 of the hand-over. The merge hold is written last, so `verify_done` implies a record. */
async function handOff(taskId: number, pr: MergedPr): Promise<boolean> {
  const [{ prisma }, cancel, recorder, waits, hold] = await Promise.all([
    import('../../../config/database'),
    import('../publication-cancellation-guard'),
    import('../transition-recorder'),
    import('../github-outage/publish-wait-records'),
    import('../required-merge-hold'),
  ]);
  if (await cancel.isLatestExecutionCancelled(taskId)) return false;

  if (!(await hasCiRepairMergeRecord(taskId, pr.prNumber))) {
    const status = pr.workflowStatus;
    await recorder.recordTransition({
      taskId,
      fromStatus: status,
      toStatus: status ?? 'in_progress',
      actor: 'system',
      cause: CI_REPAIR_PR_MERGED_CAUSE,
      phase: 'implement',
      metadata: {
        prNumber: pr.prNumber,
        mergedAt: pr.mergedAt,
        unpublishedChanges: await countUnpublished(taskId),
      },
    });
    // Read back: recordTransition never throws, and the completion depends on this row.
    if (!(await hasCiRepairMergeRecord(taskId, pr.prNumber))) return false;
  }

  await waits.closePublishWait(prisma, taskId, 'pr_merged');
  if (await waits.isPublishWaitOpen(prisma, taskId)) return false;

  await prisma.gitHubPullRequest
    .updateMany({
      where: { integrationId: pr.integrationId, prNumber: pr.prNumber, state: 'open' },
      data: { state: 'merged', updatedAt: new Date() },
    })
    .catch(() => {}); // the merged-task recovery writes it again

  const readStatus = async () =>
    (await prisma.task.findUnique({ where: { id: taskId }, select: { workflowStatus: true } }))
      ?.workflowStatus ?? null;
  const fromStatus = await readStatus();
  if (fromStatus === 'completed') return true;
  const held = await hold.holdForRequiredMerge({
    taskId,
    fromStatus,
    source: CI_REPAIR_PR_MERGED_CAUSE,
    metadata: { prNumber: pr.prNumber },
  });
  // Losing the write to another path that reached the same hold is still a hand-over.
  return held || (await readStatus()) === 'verify_done';
}

/**
 * Hand the round over when its PR is merged. Never throws and never blocks.
 *
 * @param taskId - Task in a CI-repair round / CI 修正の回のタスク
 * @returns `not_merged` leaves the publication as it was / 結果
 */
export async function settleMergedCiRepair(taskId: number): Promise<MergedSettleResult> {
  const pr = await readMergedPr(taskId);
  if (!pr) return 'not_merged';
  try {
    if (await handOff(taskId, pr)) return 'handed_off';
  } catch (err) {
    log.warn({ err, taskId, prNumber: pr.prNumber }, '[ci-repair-merged] hand-over failed');
  }
  // Free the execution slot; the watcher's sweep finishes the hand-over.
  await import('./publish-default-deps')
    .then((m) => m.releaseQueueItemForOutage(taskId))
    .catch((err: unknown) => {
      log.warn({ err, taskId }, '[ci-repair-merged] could not release the queue item');
    });
  return 'incomplete';
}
