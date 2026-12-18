/**
 * github-outage/publish-resume
 *
 * Publishes the tasks whose push / PR creation waited for GitHub (task 1732), once the status page
 * reads healthy again: the same commit/PR operations after verification, and the fix push followed
 * by the verifier for a CI-repair round. Not responsible for deciding to wait (publish-wait.ts) or
 * for classifying the publication result (publish/publication-settle.ts).
 *
 * NOTE: Static imports stay minimal and everything else is imported lazily — the review-hold route
 * and the watcher tick load this module.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { createLogger } from '../../../config/logger';
import { logCycleEvent } from '../../observability';
import type { OverridePublisher } from '../publish/override-publisher';
import type { OpenPublishWait } from './publish-wait-records';
import {
  blockMissingWorktree,
  mayStillPublish,
  overrideDrift,
  readLatestMergeHoldId,
  recordFreshMergeHold,
} from './publish-resume-checks';

const execFileAsync = promisify(execFile);
const log = createLogger('workflow:publish-resume');
const SOURCE = 'publish_resume';

/** Side effects a test replaces. */
export interface PublishResumeDeps {
  worktreeExists(path: string): boolean;
  isTreeClean(cwd: string): Promise<boolean>;
  startVerifier(taskId: number, themeId: number | null): Promise<void>;
}

const defaultDeps: PublishResumeDeps = {
  worktreeExists: (path) => existsSync(path),
  isTreeClean: async (cwd) => {
    const out = await execFileAsync('git', ['status', '--porcelain'], { cwd, timeout: 30_000 })
      .then((r) => r.stdout.trim())
      .catch(() => null);
    return out === '';
  },
  startVerifier: async (taskId, themeId) => {
    const { prisma } = await import('../../../config/database');
    if (themeId != null) {
      const run = await prisma.themeAutoRun.findFirst({
        where: { themeId },
        select: { enabled: true },
      });
      // An armed theme picks the task up itself; a second starter would race it.
      if (run?.enabled) return;
    }
    const { WorkflowOrchestrator } = await import('../workflow-orchestrator');
    await WorkflowOrchestrator.getInstance().advanceWorkflow(taskId, 'ja');
  },
};

let deps = defaultDeps;
let publisher: OverridePublisher | null = null;
let running: Promise<void> | null = null;

/**
 * Hand in the commit/PR operations (they live in routes, which services must not import).
 *
 * @param p - Publisher from the route layer / route 層の公開処理
 */
export function registerPublishResumePublisher(p: OverridePublisher): void {
  publisher = p;
}

/**
 * Test-only: replace the side effects. null restores the defaults.
 *
 * @param d - Partial deps / 差し替える依存
 */
export function _setPublishResumeDepsForTests(d: Partial<PublishResumeDeps> | null): void {
  deps = d ? { ...defaultDeps, ...d } : defaultDeps;
}

/**
 * Publish every parked wait that may go now. Single-flight; never throws.
 *
 * @returns Settles when this pass is over / この回の完了
 */
export function resumePublishWaits(): Promise<void> {
  running ??= resumeAll()
    .catch((err: unknown) => {
      log.warn({ err }, '[publish-resume] Pass failed');
    })
    .finally(() => {
      running = null;
    });
  return running;
}

async function githubIsBack(): Promise<boolean> {
  const [{ outageDeps }, { classifyStatus }, { getOutageState }] = await Promise.all([
    import('./gate'),
    import('./classify'),
    import('./state'),
  ]);
  const summary = await outageDeps()
    .fetchStatus()
    .catch(() => null);
  return classifyStatus(summary).kind === 'ok' && getOutageState().episode?.kind !== 'outage';
}

async function resumeAll(): Promise<void> {
  if (!(await githubIsBack())) return;
  const [{ prisma }, { PUBLISH_OUTAGE_WAIT_CAUSE }] = await Promise.all([
    import('../../../config/database'),
    import('../record-only-causes'),
  ]);
  const rows = await prisma.workflowTransition.findMany({
    where: { cause: PUBLISH_OUTAGE_WAIT_CAUSE, task: { status: 'in-progress' } },
    select: { taskId: true },
    distinct: ['taskId'],
  });
  for (const { taskId } of rows) {
    await resumeTask(taskId).catch((err: unknown) => {
      log.warn({ err, taskId }, '[publish-resume] Resume failed — retrying on a later tick');
    });
  }
}

async function resumeTask(taskId: number): Promise<void> {
  const [{ prisma }, records, waits, judge, cancel, live, inFlight, holdState] = await Promise.all([
    import('../../../config/database'),
    import('./publish-wait-records'),
    import('./publish-wait'),
    import('./publish-outage-judge'),
    import('../publication-cancellation-guard'),
    import('../workflow-reconciler-undispatchable'),
    import('../verify-completion-inflight'),
    import('../review-hold-state'),
  ]);
  const wait = await records.readParkedPublishWait(prisma, taskId);
  if (!wait) return;
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      autoRunExcluded: true,
      themeId: true,
      workingDirectory: true,
      theme: { select: { repositoryUrl: true, workingDirectory: true } },
    },
  });
  if (!task || task.autoRunExcluded) return;
  const hints = {
    repositoryUrl: task.theme?.repositoryUrl,
    cwd: task.workingDirectory ?? task.theme?.workingDirectory,
  };
  if (!(await judge.mayResumePublish(taskId, hints))) return;
  if (await cancel.isLatestExecutionCancelled(taskId)) return;
  if (await live.hasLiveExecution(taskId)) return;
  if (inFlight.hasVerifyCompletionInFlight(taskId)) return;
  if ((await holdState.probeReviewHold(taskId)).state !== 'clear') return;

  logCycleEvent('github.outage_rechecked', {
    task: taskId,
    source: SOURCE,
    stage: wait.metadata.stage,
  });
  if (wait.metadata.stage === 'ci_repair') return resumeCiRepair(wait, task.themeId);

  // Restores the merge-wait shape when the process stopped before the entry point could hold.
  if (!(await waits.holdPublishWait({ taskId, source: SOURCE }))) return;
  const work = resumeVerifyPublication(wait);
  inFlight.registerVerifyCompletion(taskId, work);
  await work;
}

async function resumeVerifyPublication(wait: OpenPublishWait): Promise<void> {
  const { taskId } = wait;
  const operations = publisher;
  if (!operations) {
    log.warn({ taskId }, '[publish-resume] No publisher registered');
    return;
  }
  const { resolvePublishWorktree } = await import('../publish/workflow-auto-commit-binding');
  const worktree = await resolvePublishWorktree(taskId);
  const usable = !!worktree && deps.worktreeExists(worktree);
  const { override } = wait.metadata;
  const drift =
    usable && override ? await overrideDrift(taskId, worktree, override, deps.isTreeClean) : null;
  // Before any write: an exclusion or stop set during the lookups owns the task now.
  if (!(await mayStillPublish(wait))) return;
  if (!usable) return blockMissingWorktree(taskId);

  const settle = await import('../publish/publication-settle');
  if (override && drift) {
    await settle.reHoldOverride(taskId, override, drift);
    return;
  }

  const [{ readWorkflowFile }, { PUBLICATION_CANCELLED_ERROR }, { PR_CREATION_IN_FLIGHT_ERROR }] =
    await Promise.all([
      import('../workflow-file-utils'),
      import('../publication-cancellation-guard'),
      import('../pr-in-flight-wait'),
    ]);
  // Task 2023: same rule as the first publication. A failed read throws and retries later.
  const shortcut = await import('../no-change-shortcut/completion');
  if (await shortcut.withdrawIfWorktreeChanged(taskId)) return;
  const verifyContent = (await readWorkflowFile(taskId, 'verify')) ?? '';
  const previousHoldId = await readLatestMergeHoldId(taskId);
  // NOTE: No binding — the commit already exists, so the pre-commit diff check cannot match.
  const acpr = await operations
    .performAutoCommitAndPR(taskId, verifyContent, {
      outageWait: { source: SOURCE, override, mayPublish: () => mayStillPublish(wait) },
    })
    .catch(
      (err: unknown) =>
        ({
          error: `commit/PR が例外で終了しました: ${err instanceof Error ? err.message : String(err)}`,
        }) as Awaited<ReturnType<OverridePublisher['performAutoCommitAndPR']>>,
    );
  // A stop owns its outcome, the PR lock's holder owns its own, and a wait stays a wait.
  if (
    acpr.error === PUBLICATION_CANCELLED_ERROR ||
    acpr.autoPRResult?.error === PR_CREATION_IN_FLIGHT_ERROR ||
    acpr.outageWait === 'waiting'
  ) {
    return;
  }
  const outcome = await settle.settlePublication({
    taskId,
    verifyContent,
    acpr,
    publisher: operations,
    source: SOURCE,
    metadata: { publishResume: true },
  });
  if (outcome === 'held_for_merge') await recordFreshMergeHold(taskId, previousHoldId);
  log.info({ taskId, outcome }, '[publish-resume] Published after the outage');
}

async function resumeCiRepair(wait: OpenPublishWait, themeId: number | null): Promise<void> {
  const { taskId } = wait;
  const [{ prisma }, ci, defaults, records, { holdCiRepairForOutage }] = await Promise.all([
    import('../../../config/database'),
    import('../ci-repair-round/ci-repair-publish'),
    import('../ci-repair-round/publish-default-deps'),
    import('./publish-wait-records'),
    import('./publish-wait'),
  ]);
  const base = await defaults.loadDefaultDeps();
  // The publication asks isCancelled right before every push: re-check the whole shape there.
  const guarded = {
    ...base,
    isCancelled: async (id: number) =>
      (await base.isCancelled(id)) || !(await mayStillPublish(wait)),
  };
  const result = await ci.pushCiRepairFixIfDue(taskId, guarded).catch((err: unknown) => ({
    outcome: 'publish_crashed' as const,
    proceed: false,
    reason: err instanceof Error ? err.message : String(err),
  }));
  // A merged PR is the hand-over's to finish (the watcher retries it); nothing to block.
  if (result.outcome === 'canceled' || result.outcome === 'pr_merged') return;
  if (result.outcome === 'recovered') {
    await records.closePublishWait(prisma, taskId, 'recovered');
    return;
  }
  if (result.outcome === 'pushed' || result.outcome === 'no_diff') {
    // Asked while the wait is still open; the published head closes it either way.
    const start = await mayStillPublish(wait);
    await records.closePublishWait(
      prisma,
      taskId,
      result.outcome === 'pushed' ? 'published' : 'no_diff',
    );
    if (start) await deps.startVerifier(taskId, themeId);
    return;
  }
  // A failure that raced an exclusion or stop must not block the task over it.
  if (!(await mayStillPublish(wait))) return;
  if (await holdCiRepairForOutage(prisma, taskId, result, defaults.releaseQueueItemForOutage)) {
    return;
  }
  await ci.blockCiRepairRound(taskId, result);
}
