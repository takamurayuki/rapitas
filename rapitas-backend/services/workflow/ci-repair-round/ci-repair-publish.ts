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
  CI_REPAIR_PUBLISH_FAILED_CAUSE,
  type CiRepairRoundRecord,
} from './round-state';
import type { GitRunner, PublishTarget } from './publish-target';
import { loadDefaultDeps } from './publish-default-deps';

const log = createLogger('workflow:ci-repair-publish');

/** Every result of {@link pushCiRepairFixIfDue}. */
export type CiRepairPublishOutcome =
  | 'not_ci_repair_round'
  | 'canceled'
  | 'pushed'
  | 'no_diff'
  | 'target_unresolved'
  | 'git_unreadable'
  | 'presave_failed'
  | 'commit_failed'
  | 'push_rejected'
  | 'push_failed';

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
  record(input: RecordTransitionInput): Promise<void>;
  readWorkflowStatus(taskId: number): Promise<string | null>;
  /** Conditional `status: blocked` write; may throw when it loses the CAS. */
  block?(taskId: number): Promise<void>;
}

const NON_FAST_FORWARD_RE = /non-fast-forward|fetch first|tip of your current branch is behind/i;
const SHA_RE = /^[0-9a-f]{40}$/i;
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

async function revParse(git: GitRunner, cwd: string, ref: string): Promise<string | null> {
  const out = (await git(['rev-parse', ref], cwd).catch(() => '')).trim();
  return SHA_RE.test(out) ? out : null;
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
  const round = await d.readRound(taskId);
  if (!round?.inRound) return done('not_ci_repair_round');
  const failedHeadSha = round.failedHeadSha;
  if (await d.isCancelled(taskId)) return done('canceled', { failedHeadSha });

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
  if (failedHeadSha && localHead === failedHeadSha) {
    await d.record(
      transition(taskId, await d.readWorkflowStatus(taskId), CI_REPAIR_NO_DIFF_CAUSE, evidence()),
    );
    return done('no_diff', evidence());
  }

  if (localHead !== remoteHead) {
    // Re-check right before the irreversible step: a stop may have landed meanwhile.
    if (await d.isCancelled(taskId)) return done('canceled', evidence());
    let pushed = await d.push(cwd, branch);
    if (!pushed.success && NON_FAST_FORWARD_RE.test(pushed.error ?? '')) {
      // update-branch moved only the remote; take it in once (no rebase: no history rewrite).
      const merged = await d
        .git(['merge', '--no-edit', `origin/${branch}`], cwd)
        .then(() => true)
        .catch(async (err: unknown) => {
          await d.git(['merge', '--abort'], cwd).catch(() => '');
          log.warn(
            { err, taskId, branch },
            '[ci-repair-publish] merge of the remote head conflicted',
          );
          return false;
        });
      if (!merged) return done('push_rejected', { ...evidence(), reason: 'merge conflict' });
      pushed = await d.push(cwd, branch);
      if (!pushed.success) return done('push_rejected', { ...evidence(), reason: pushed.error });
    } else if (!pushed.success) {
      return done('push_failed', { ...evidence(), reason: pushed.error });
    }
    localHead = await revParse(d.git, cwd, 'HEAD');
    remoteHead = await revParse(d.git, cwd, remoteRef);
    if (!localHead || localHead !== remoteHead) {
      return done('push_failed', { ...evidence(), reason: 'remote head does not match HEAD' });
    }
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

function transition(
  taskId: number,
  status: string | null,
  cause: string,
  metadata: Record<string, unknown>,
  extra: Partial<RecordTransitionInput> = {},
): RecordTransitionInput {
  const s = status ?? 'in_progress';
  return {
    taskId,
    fromStatus: s,
    toStatus: s,
    actor: 'system',
    cause,
    phase: 'implement',
    metadata,
    ...extra,
  };
}

/**
 * Stop a CI-repair round whose publication failed: record
 * `ci_repair_publish_failed` (one-line reason for the supervisor), then block
 * the task so no verifier judges the stale head. Never throws.
 *
 * @param taskId - Task id / タスクID
 * @param result - Failed publication result / 失敗した公開処理の結果
 * @param injected - Deps override (tests) / 依存の差し替え
 */
export async function blockCiRepairRound(
  taskId: number,
  result: CiRepairPublishResult,
  injected?: CiRepairPublishDeps,
): Promise<void> {
  const d = injected ?? (await loadDefaultDeps());
  const status = await d.readWorkflowStatus(taskId).catch(() => null);
  await d.record(
    transition(
      taskId,
      status,
      CI_REPAIR_PUBLISH_FAILED_CAUSE,
      {
        outcome: result.outcome,
        reason: result.reason ?? null,
        localHead: result.localHead ?? null,
        remoteHead: result.remoteHead ?? null,
        dirtyCount: result.dirtyCount ?? null,
        failedHeadSha: result.failedHeadSha ?? null,
      },
      {
        invariantViolation: true,
        invariantMessage: `CI repair fix was not published (${result.outcome}); verifier not started`,
      },
    ),
  );
  try {
    await d.block?.(taskId);
  } catch (err) {
    // Lost the updatedAt CAS: another path rewrote the task. The record stays; do not advance.
    log.warn({ err, taskId }, '[ci-repair-publish] could not write blocked after publish failure');
  }
  log.warn({ taskId, ...result }, '[ci-repair-publish] CI repair round blocked');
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
  const result = await pushCiRepairFixIfDue(taskId, injected);
  if (result.proceed) return true;
  await blockCiRepairRound(taskId, result, injected);
  return false;
}
