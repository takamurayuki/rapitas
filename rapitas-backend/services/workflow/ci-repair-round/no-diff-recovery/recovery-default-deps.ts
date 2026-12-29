/**
 * ci-repair-round / no-diff-recovery / recovery-default-deps
 *
 * Wires the real gh, git and DB implementations behind RecoveryDeps. Not
 * responsible for the recovery order (recovery.ts).
 */
import type { RecoveryDeps } from './recovery';

/**
 * Build the production deps of the no-diff recovery.
 *
 * @returns Deps backed by Prisma, git and gh / 本番の依存
 */
export async function loadDefaultRecoveryDeps(): Promise<RecoveryDeps> {
  // Dynamic imports: the callers sit on hot paths and these reach the verification layer.
  const [
    { prisma },
    project,
    round,
    target,
    presave,
    checks,
    red,
    github,
    records,
    recorder,
    cancel,
    hold,
  ] = await Promise.all([
    import('../../../../config'),
    import('../../auto-merge/project-checks'),
    import('../round-state'),
    import('../publish-target'),
    import('../presave-checks'),
    import('../../auto-merge-checks'),
    import('../../auto-merge-cancelled-checks'),
    import('./github'),
    import('./records'),
    import('../../transition-recorder'),
    import('../../publication-cancellation-guard'),
    import('../../required-merge-hold'),
  ]);
  return {
    readRound: (id) => round.readCiRepairRound(id),
    isCancelled: (id) => cancel.isLatestExecutionCancelled(id),
    readTask: (id) =>
      prisma.task.findUnique({ where: { id }, select: { status: true, workflowStatus: true } }),
    readHistory: records.readRecoveryHistory,
    resolveTarget: (id) => target.resolvePublishTarget(id),
    listChanges: (cwd) => presave.listWorkingTreeChanges(cwd),
    git: target.defaultGitRunner,
    readPrHead: (cwd, pr) => checks.readHeadSha(cwd, pr),
    readFailedChecks: async (cwd, pr) => {
      const blocking = checks.blockingChecks();
      const all = blocking ? await checks.readPrChecks(cwd, pr) : null;
      if (!all) return null;
      const gating = await project.resolveGatingNames({ cwd, prNumber: pr }, all, blocking);
      return gating ? red.splitRedChecks(all, gating).failed : null;
    },
    readBehindBy: github.readBehindBy,
    readRun: github.readRunState,
    rerunRun: github.rerunFailedJobs,
    updateBranch: (cwd, pr) => checks.updatePrBranch(cwd, pr),
    record: (input) => recorder.recordTransition(input),
    hold: (p) => hold.holdForRequiredMerge(p),
  };
}
