/**
 * ci-repair-round / publish-default-deps
 *
 * Wires the real git, DB and pre-save implementations behind
 * CiRepairPublishDeps. Not responsible for the publication order itself
 * (ci-repair-publish.ts).
 */
import type { CiRepairPublishDeps } from './ci-repair-publish';

/**
 * Build the production deps for the CI-repair publication.
 *
 * @returns Deps backed by Prisma, git and the pre-save stage / 本番の依存
 */
export async function loadDefaultDeps(): Promise<CiRepairPublishDeps> {
  // Dynamic imports: this module is pulled in by the executor's post-processing,
  // and the pre-save stage reaches into the verification layer.
  const [{ prisma }, round, target, presave, push, recorder, cancel, blocked, orch] =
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
    record: (input) => recorder.recordTransition(input),
    readWorkflowStatus: async (id) =>
      (await prisma.task.findUnique({ where: { id }, select: { workflowStatus: true } }))
        ?.workflowStatus ?? null,
    block: async (id) => {
      await blocked.writeBlockedTask(prisma, id);
    },
  };
}
