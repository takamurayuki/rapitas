/**
 * ci-repair-round / ci-repair-publish
 *
 * Publishes a CI-repair fix at the END of the implementer phase — before the
 * verifier starts — so the verifier judges CI on the pushed head instead of
 * the stale failed one (task 1599: 1585 was bounced on the pre-push head).
 * Not responsible for the merge hold (still the verify gate's job after the
 * verifier passes) or for normal, non-CI-repair rounds, which keep the
 * "push only after the gate" order of workflow-auto-commit.ts.
 */
import { createLogger } from '../../../config/logger';
import type { RecordTransitionInput } from '../transition-recorder';
import {
  CI_REPAIR_FIX_PUSHED_CAUSE,
  CI_REPAIR_NO_DIFF_CAUSE,
  type CiRepairRoundRecord,
} from './round-state';
import type { StrategyResult } from '../conflict-resolution/resolve-strategies';
import type { GitRunner, PublishTarget } from './publish-target';
import { pushToPrBranch, revParse } from './ci-repair-push-step';
import { loadDefaultDeps } from './publish-default-deps';
import { blockCiRepairRound, transition } from './ci-repair-block';
import type { MergedSettleResult } from './merged-pr';

export { blockCiRepairRound };

const log = createLogger('workflow:ci-repair-publish');

/** Every result of {@link pushCiRepairFixIfDue}. */
export type CiRepairPublishOutcome =
  | 'not_ci_repair_round'
  | 'canceled'
  | 'pushed'
  | 'no_diff'
  /** No diff, and the branch was updated / the failed jobs re-run (task 1659). */
  | 'recovered'
  /** GitHub merged the PR: handed to the merge completion, nothing to push or block (task 1863). */
  | 'pr_merged'
  | 'target_unresolved'
  | 'git_unreadable'
  | 'presave_failed'
  | 'commit_failed'
  | 'push_rejected'
  | 'push_failed'
  | 'publish_crashed';

/** Outcome plus the evidence recorded for it. */
export interface CiRepairPublishResult {
  outcome: CiRepairPublishOutcome;
  /** False: the verifier must not start; the caller blocks and records. */
  proceed: boolean;
  reason?: string;
  pushedSha?: string | null;
  failedHeadSha?: string | null;
  localHead?: string | null;
  remoteHead?: string | null;
  dirtyCount?: number | null;
}

/** Everything the publication touches — injectable so tests never run git or the DB. */
export interface CiRepairPublishDeps {
  readRound(taskId: number): Promise<CiRepairRoundRecord | null>;
  isCancelled(taskId: number): Promise<boolean>;
  resolveTarget(taskId: number): Promise<PublishTarget | null>;
  listChanges(cwd: string): Promise<string[] | null>;
  preSave(p: {
    taskId: number;
    gitCwd: string;
    preferredBaseBranch: string;
  }): Promise<{ ok: boolean; summary: string }>;
  commit(p: {
    taskId: number;
    cwd: string;
    baseBranch: string;
    message: string;
  }): Promise<{ success: boolean; hash?: string; error?: string }>;
  git: GitRunner;
  push(cwd: string, branch: string): Promise<{ success: boolean; error?: string }>;
  /** Resolve a conflicted merge of the remote head by type; absent = abort as before. */
  resolveConflicts?(p: { taskId: number; cwd: string }): Promise<StrategyResult>;
  record(input: RecordTransitionInput): Promise<void>;
  readWorkflowStatus(taskId: number): Promise<string | null>;
  /** Conditional `status: blocked` write with its reason; may throw when it loses the CAS. */
  block?(taskId: number, reason: string): Promise<void>;
  /** Hand back the task's `running` queue item so the runner stops advancing it. */
  releaseQueueItem?(taskId: number, outcome: CiRepairPublishOutcome): Promise<void>;
  /** Update the PR / re-run failed jobs for a no-diff round; true when the task was held. */
  recover?(taskId: number): Promise<boolean>;
  /** True when this round was already recovered; re-asserts its merge hold. */
  resumeRecovery?(taskId: number): Promise<boolean>;
  /** Task 1732: keep the round waiting when GitHub explains the failure; true when it waits. */
  holdForOutage?(taskId: number, result: CiRepairPublishResult): Promise<boolean>;
  /** Close an earlier outage wait once the round's head is on the PR. */
  closeOutageWait?(taskId: number, reason: string): Promise<void>;
  /** Hand the round over when GitHub reports its PR merged (task 1863). */
  settleMergedPr?(taskId: number): Promise<MergedSettleResult>;
}

const PROCEEDING: ReadonlySet<CiRepairPublishOutcome> = new Set([
  'not_ci_repair_round',
  'canceled',
  'pushed',
  'no_diff',
]);

function done(
  outcome: CiRepairPublishOutcome,
  extra: Omit<CiRepairPublishResult, 'outcome' | 'proceed'> = {},
): CiRepairPublishResult {
  return { outcome, proceed: PROCEEDING.has(outcome), ...extra };
}

/** True once the PR is known merged. An unreadable answer is "not merged": the old path decides. */
async function settledAsMerged(d: CiRepairPublishDeps, taskId: number): Promise<boolean> {
  const settled = await d.settleMergedPr?.(taskId).catch((err: unknown) => {
    log.warn({ err, taskId }, '[ci-repair-publish] merged-PR check crashed');
    return 'not_merged' as const;
  });
  return settled === 'handed_off' || settled === 'incomplete';
}

/**
 * In a CI-repair round, commit the implementer's fix and push it to the open
 * PR's branch. Outside a round this is a no-op.
 *
 * @param taskId - Task whose implementer phase just succeeded / 実装担当が終わったタスク
 * @param injected - Deps override (tests) / 依存の差し替え
 * @returns Outcome; `proceed: false` means do not start the verifier / 結果
 */
export async function pushCiRepairFixIfDue(
  taskId: number,
  injected?: CiRepairPublishDeps,
): Promise<CiRepairPublishResult> {
  const d = injected ?? (await loadDefaultDeps());
  let result: CiRepairPublishResult;
  try {
    result = await publishRound(taskId, d);
  } catch (err) {
    if (await settledAsMerged(d, taskId)) return done('pr_merged');
    throw err;
  }
  if (result.proceed || ['canceled', 'recovered', 'pr_merged'].includes(result.outcome)) {
    return result;
  }
  // The PR may have been merged (and its branch deleted) while the publication ran.
  return (await settledAsMerged(d, taskId))
    ? done('pr_merged', { failedHeadSha: result.failedHeadSha })
    : result;
}

async function publishRound(
  taskId: number,
  d: CiRepairPublishDeps,
): Promise<CiRepairPublishResult> {
  const round = await d.readRound(taskId);
  if (!round?.inRound) {
    // The question path may have recovered the round during this run: keep the verifier out.
    return done((await d.resumeRecovery?.(taskId)) ? 'recovered' : 'not_ci_repair_round');
  }
  const failedHeadSha = round.failedHeadSha;
  if (await d.isCancelled(taskId)) return done('canceled', { failedHeadSha });
  // Before resolveTarget: a local row already reading merged would block as target_unresolved.
  if (await settledAsMerged(d, taskId)) return done('pr_merged', { failedHeadSha });

  const target = await d.resolveTarget(taskId);
  if (!target) return done('target_unresolved', { failedHeadSha, reason: 'no open PR/worktree' });
  const { cwd, branch } = target;
  const onBranch = (await d.git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).catch(() => '')).trim();
  if (onBranch !== branch) {
    return done('target_unresolved', {
      failedHeadSha,
      reason: `worktree is on '${onBranch || '?'}', not the PR branch '${branch}'`,
    });
  }

  const changes = await d.listChanges(cwd);
  if (changes == null) return done('git_unreadable', { failedHeadSha, reason: 'git status' });
  if (changes.length > 0) {
    const pre = await d.preSave({ taskId, gitCwd: cwd, preferredBaseBranch: target.baseBranch });
    if (!pre.ok) {
      return done('presave_failed', {
        failedHeadSha,
        reason: pre.summary,
        dirtyCount: changes.length,
      });
    }
    const c = await d.commit({
      taskId,
      cwd,
      baseBranch: target.baseBranch,
      message: `fix(ci-repair): address failing CI checks for task #${taskId}`,
    });
    const left = await d.listChanges(cwd);
    if (!c.success || left == null || left.length > 0) {
      return done('commit_failed', {
        failedHeadSha,
        reason: c.error ?? 'uncommitted changes remain after the commit',
        dirtyCount: left?.length ?? null,
      });
    }
  }

  const fetched = await d
    .git(['fetch', 'origin', branch], cwd)
    .then(() => true)
    .catch(() => false);
  let localHead = await revParse(d.git, cwd, 'HEAD');
  const remoteRef = `refs/remotes/origin/${branch}`;
  let remoteHead = await revParse(d.git, cwd, remoteRef);
  const evidence = () => ({ failedHeadSha, localHead, remoteHead, dirtyCount: 0 });
  if (!fetched || !localHead || !remoteHead) {
    return done('git_unreadable', { ...evidence(), reason: 'fetch / rev-parse' });
  }
  // NOTE: Task 1659 — after an update-branch the worktree HEAD is behind the failed head. It
  // holds nothing new, so it is no diff; merging and "pushing" it would record a fix.
  const staleOnly =
    !!failedHeadSha &&
    localHead !== failedHeadSha &&
    remoteHead === failedHeadSha &&
    (await d.git(['rev-list', '--count', `${failedHeadSha}..HEAD`], cwd).catch(() => '')).trim() ===
      '0';
  if (failedHeadSha && (localHead === failedHeadSha || staleOnly)) {
    await d.record(
      transition(taskId, await d.readWorkflowStatus(taskId), CI_REPAIR_NO_DIFF_CAUSE, evidence()),
    );
    const recovered = await d.recover?.(taskId).catch((err: unknown) => {
      log.warn({ err, taskId }, '[ci-repair-publish] no-diff recovery crashed');
      return false;
    });
    return done(recovered ? 'recovered' : 'no_diff', evidence());
  }

  if (localHead !== remoteHead) {
    const step = await pushToPrBranch(d, { taskId, cwd, branch, remoteRef });
    if (!step.ok) return done(step.outcome, { ...evidence(), reason: step.reason });
    localHead = step.localHead;
    remoteHead = step.remoteHead;
  }

  const ev = { ...evidence(), pushedSha: localHead };
  await d.record(
    transition(taskId, await d.readWorkflowStatus(taskId), CI_REPAIR_FIX_PUSHED_CAUSE, ev),
  );
  log.info(
    { taskId, branch, pushedSha: localHead, failedHeadSha },
    '[ci-repair-publish] fix pushed',
  );
  return done('pushed', ev);
}

/**
 * Run the implementer-end publication and settle a failure. The single entry
 * point the executor's post-processing calls.
 *
 * @param taskId - Task whose implementer phase just succeeded / 実装担当が終わったタスク
 * @param injected - Deps override (tests) / 依存の差し替え
 * @returns True when the verifier may start / 検証担当へ進んでよければ true
 */
export async function publishCiRepairFixBeforeVerify(
  taskId: number,
  injected?: CiRepairPublishDeps,
): Promise<boolean> {
  let result: CiRepairPublishResult;
  try {
    result = await pushCiRepairFixIfDue(taskId, injected);
  } catch (err) {
    // NOTE: Task 1599 R1 — a crash is not a success: the fix may be unpublished.
    result = done('publish_crashed', { reason: err instanceof Error ? err.message : String(err) });
  }
  if (['pushed', 'no_diff', 'recovered'].includes(result.outcome)) {
    const d = injected ?? (await loadDefaultDeps());
    // NOTE: Task 1732 — an unclosed wait only holds the merge; it must not lose this round's result.
    await d.closeOutageWait?.(taskId, result.outcome).catch((err: unknown) => {
      log.warn({ err, taskId }, '[ci-repair-publish] could not close the outage wait');
    });
  }
  // A stop owns its own outcome: neither a publish failure nor a reason to start the verifier.
  // A recovered or merged round is held for the merge: nothing to verify and nothing to block.
  if (['canceled', 'recovered', 'pr_merged'].includes(result.outcome)) return false;
  if (result.proceed) return true;
  const waits = await (injected ?? (await loadDefaultDeps()))
    .holdForOutage?.(taskId, result)
    .catch(() => false);
  if (waits) return false;
  await blockCiRepairRound(taskId, result, injected).catch((err: unknown) => {
    log.error({ err, taskId }, '[ci-repair-publish] settling the failed round crashed');
  });
  return false;
}
