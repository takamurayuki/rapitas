/**
 * ci-repair-round / publish-default-deps
 *
 * Wires the real git, DB and pre-save implementations behind
 * CiRepairPublishDeps. Not responsible for the publication order itself
 * (ci-repair-publish.ts).
 */
import { prisma as defaultPrisma } from '../../../config';
import { AWAITING_CI_PHASE } from '../awaiting-ci';
import type { CiRepairPublishDeps, CiRepairPublishOutcome } from './ci-repair-publish';
import { CI_REPAIR_PUBLISH_FAILED_CAUSE } from './round-state';
import { resolveByStrategyDefault } from '../conflict-resolution/resolve-default-dep';

/**
 * Hand back the task's `running` queue item as `failed`, so the WorkflowRunner's
 * per-pass isItemStillOwned check stops it before it starts the verifier.
 * Conditional on `status: 'running'`, so a repeat call changes nothing.
 *
 * @param taskId - Task whose round failed / 失敗したタスク
 * @param outcome - Publication outcome for the error message / 公開処理の結果
 */
export async function releaseRunningQueueItem(
  taskId: number,
  outcome: CiRepairPublishOutcome,
): Promise<void> {
  // NOTE: `failed`, not `cancelled` — cancelled means a stop, and the two must stay distinguishable.
  await defaultPrisma.workflowQueueItem.updateMany({
    where: { taskId, status: 'running' },
    data: {
      status: 'failed',
      errorMessage: `ci_repair_publish_failed: ${outcome}`,
      completedAt: new Date(),
    },
  });
}

/**
 * Hand the `running` queue item back while the round waits for GitHub (task 1732): completed and
 * awaiting CI, so the slot is freed and no verifier starts.
 *
 * @param taskId - Waiting task / 待っているタスク
 */
export async function releaseQueueItemForOutage(taskId: number): Promise<void> {
  await defaultPrisma.workflowQueueItem.updateMany({
    where: { taskId, status: 'running' },
    data: { status: 'completed', currentPhase: AWAITING_CI_PHASE, completedAt: new Date() },
  });
}

/**
 * Build the production deps for the CI-repair publication.
 *
 * @returns Deps backed by Prisma, git and the pre-save stage / 本番の依存
 */
export async function loadDefaultDeps(): Promise<CiRepairPublishDeps> {
  // Dynamic imports: this module is pulled in by the executor's post-processing,
  // and the pre-save stage reaches into the verification layer.
  const [{ prisma }, round, target, presave, push, recorder, cancel, blocked, orch, recovery] =
    await Promise.all([
      import('../../../config'),
      import('./round-state'),
      import('./publish-target'),
      import('./presave-checks'),
      import('./existing-pr-push'),
      import('../transition-recorder'),
      import('../publication-cancellation-guard'),
      import('../blocked-task-write'),
      import('../../agents/agent-orchestrator'),
      import('./no-diff-recovery/recovery'),
    ]);
  const [wait, waitRecords, merged] = await Promise.all([
    import('../github-outage/publish-wait'),
    import('../github-outage/publish-wait-records'),
    import('./merged-pr'),
  ]);
  return {
    readRound: (id) => round.readCiRepairRound(id),
    isCancelled: (id) => cancel.isLatestExecutionCancelled(id),
    resolveTarget: (id) => target.resolvePublishTarget(id),
    listChanges: (cwd) => presave.listWorkingTreeChanges(cwd),
    preSave: (p) => presave.runPreSaveChecks(p),
    commit: (p) =>
      presave.saveTaskWorkLocally({
        orchestrator: orch.AgentOrchestrator.getInstance(prisma),
        gitCwd: p.cwd,
        // The worktree is already on the PR branch (checked by the caller); no switch.
        branchName: null,
        message: p.message,
        targetBranch: p.baseBranch,
      }),
    git: target.defaultGitRunner,
    push: (cwd, branch) => push.pushExistingPrBranch(cwd, branch),
    resolveConflicts: ({ taskId, cwd }) => resolveByStrategyDefault({ gitCwd: cwd, taskId }),
    record: (input) => recorder.recordTransition(input),
    readWorkflowStatus: async (id) =>
      (await prisma.task.findUnique({ where: { id }, select: { workflowStatus: true } }))
        ?.workflowStatus ?? null,
    // The write reads the latest updatedAt on every call, so a retry is a fresh CAS. It
    // completes the row blockCiRepairRound recorded just before.
    block: async (id, reason) => {
      await blocked.writeBlockedTaskWithReason(prisma, {
        taskId: id,
        cause: CI_REPAIR_PUBLISH_FAILED_CAUSE,
        alreadyRecordedCause: CI_REPAIR_PUBLISH_FAILED_CAUSE,
        reason,
        actor: 'system',
        phase: 'implement',
        source: 'ci-repair-publish',
      });
    },
    releaseQueueItem: releaseRunningQueueItem,
    recover: async (id) => (await recovery.recoverCiNoDiff(id)).recovered,
    resumeRecovery: (id) => recovery.resumeRecoveryHold(id),
    holdForOutage: (id, result) =>
      wait.holdCiRepairForOutage(prisma, id, result, releaseQueueItemForOutage),
    closeOutageWait: (id, reason) => waitRecords.closePublishWait(prisma, id, reason),
    settleMergedPr: (id) => merged.settleMergedCiRepair(id),
  };
}
