/** 差分0件の競合解消を、対象 PR の確認と審査済みの完了につなぐ。 */
import { realpath } from 'node:fs/promises';
import { prisma } from '../../config';
import type { CompletionReviewReceipt } from './requirement-replan-commit';

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const PR_FIELDS = 'number,state,mergedAt,mergeable,mergeStateStatus,headRefOid';
const NON_CONFLICTING = new Set(['CLEAN', 'HAS_HOOKS', 'BLOCKED', 'BEHIND', 'UNSTABLE']);
const UNCONFIRMED = 'zero_diff_pr_unconfirmed';

type Worktree = {
  kind: 'candidate';
  prNumber: number;
  title: string;
  repoUrl: string | null;
  path: string;
  head: string;
  branch: string | null;
  base: string | null;
};
type Unconfirmed = { kind: 'unconfirmed'; reason: string };
export type ZeroDiffTarget = Worktree | Unconfirmed | { kind: 'not_applicable' };
export type ZeroDiffClaimBinding = {
  runId: string;
  sha: string;
  prNumber: number;
  path: string;
  title: string;
  branch: string | null;
  repository: string;
};
export type ZeroDiffReviewReceipt = CompletionReviewReceipt & {
  zeroDiffClaim?: ZeroDiffClaimBinding;
};

const defaults = {
  readTask: (taskId: number) =>
    prisma.task.findUnique({
      where: { id: taskId },
      select: { title: true, parentId: true, theme: { select: { repositoryUrl: true } } },
    }),
  findWorktree: async (taskId: number) =>
    (await (await import('../agents/agent-session-resolver')).resolveLatestSessionWorktree(taskId))
      ?.worktreePath ?? null,
  canonicalPath: realpath as (path: string) => Promise<string>,
  isWorktreeRoot: async (path: string) =>
    (await import('./verification-worktree')).isVerificationWorktreeRoot(path),
  readBase: async (taskId: number) =>
    (await import('../task/task-resolver')).resolvePreferredBaseBranch(taskId),
  readDiff: async (path: string, base: string | null) =>
    (await import('./implementation-summary/worktree-changes')).readWorktreeChanges(path, {
      preferredBaseBranch: base,
    }),
  hasResidualChanges: async (path: string, head: string) => {
    const { runGitCommand } = await import('../github/git-exec');
    const git = (flags: string[]) =>
      runGitCommand(
        ['--no-optional-locks', 'diff', ...flags, '--name-only', '-z', head, '--'],
        path,
        { timeoutMs: 5000 },
      );
    // 作業ツリーの差分が相殺されていても、ステージや HEAD に変更が残り得る。
    const [staged, againstHead] = await Promise.all([git(['--cached']), git([])]);
    return staged !== '' || againstHead !== '';
  },
  readRemote: async (path: string) =>
    (await import('../github/git-exec')).ownerRepoFromGitRemote(path),
  gh: async (args: string[], path: string) =>
    (await import('../github/gh-client')).runGhCommand(args, path, { skipLog: true }),
  assertCurrent: async (receipt: CompletionReviewReceipt) =>
    (await import('./requirement-replan-commit')).assertReviewedTaskCurrent(prisma, receipt),
  writeEvidence: async (
    receipt: CompletionReviewReceipt,
    workflowStatus: string,
    metadata: Record<string, unknown>,
  ) => {
    await prisma.workflowTransition.create({
      data: {
        taskId: receipt.taskId,
        executionId: receipt.executionId,
        fromStatus: workflowStatus,
        toStatus: workflowStatus,
        actor: 'system',
        phase: 'verify',
        cause: 'zero_diff_pr_verified',
        metadata: JSON.stringify(metadata),
      },
    });
  },
  complete: async (receipt: CompletionReviewReceipt, sessionId?: number) =>
    (await import('./requirement-replan-commit')).completeReviewedTask(prisma, receipt, {
      cause: 'conflict_resolution_completed',
      sessionId,
    }),
  block: async (receipt: CompletionReviewReceipt, reason: string, workflowStatus: string) =>
    (await import('./reviewed-empty-diff')).blockReviewedEmptyDiff(
      prisma,
      receipt,
      reason,
      workflowStatus,
    ),
};

export type ZeroDiffDependencies = typeof defaults;

function unconfirmed(stage: string, error?: unknown): Unconfirmed {
  const detail = error instanceof Error ? `: ${error.message}` : '';
  return { kind: 'unconfirmed', reason: `${stage}${detail}` };
}

/** 番号を抽出し、既存の定型題名の述語で対象を確認する。 */
export async function zeroDiffPrNumber(title: string | null | undefined): Promise<number | null> {
  const number = Number(/^PR #(\d+)/.exec(title ?? '')?.[1]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const { isConflictResolutionTaskFor } = await import('./auto-merge-recovery');
  return isConflictResolutionTaskFor(number, title) ? number : null;
}

export async function inspectZeroDiffTarget(
  taskId: number,
  expectedPath?: string | null,
  deps = defaults,
): Promise<ZeroDiffTarget> {
  let stage = 'task';
  try {
    const task = await deps.readTask(taskId);
    const prNumber = await zeroDiffPrNumber(task?.title);
    if (!task || prNumber === null || task.parentId != null) return { kind: 'not_applicable' };

    stage = 'worktree';
    const recordedPath = await deps.findWorktree(taskId);
    if (!recordedPath) return unconfirmed(stage);
    const path = await deps.canonicalPath(recordedPath);
    if (
      (expectedPath != null && (await deps.canonicalPath(expectedPath)) !== path) ||
      !(await deps.isWorktreeRoot(path))
    )
      return unconfirmed(stage);

    stage = 'diff';
    const base = await deps.readBase(taskId);
    const { files, head, branch } = await deps.readDiff(path, base);
    if (!head || !OID.test(head)) return unconfirmed('worktree_head');
    if (files.length > 0 || (await deps.hasResidualChanges(path, head)))
      return { kind: 'not_applicable' };
    return {
      kind: 'candidate',
      title: task.title,
      repoUrl: task.theme?.repositoryUrl ?? null,
      prNumber,
      path,
      head,
      branch,
      base,
    };
  } catch (error) {
    return unconfirmed(stage, error);
  }
}

type PrEvidence = {
  state: 'OPEN' | 'MERGED';
  mergedAt: string | null;
  mergeable: string;
  mergeStateStatus: string;
  headRefOid: string;
};

function parseConfirmedPr(raw: string, prNumber: number): PrEvidence | null {
  const pr = JSON.parse(raw) as Record<string, unknown> | null;
  if (
    !pr ||
    pr.number !== prNumber ||
    typeof pr.headRefOid !== 'string' ||
    !OID.test(pr.headRefOid) ||
    typeof pr.mergeable !== 'string' ||
    typeof pr.mergeStateStatus !== 'string'
  )
    return null;
  const { state, mergedAt, mergeable, mergeStateStatus, headRefOid } = pr;
  if (
    state === 'MERGED' &&
    typeof mergedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T/.test(mergedAt) &&
    Number.isFinite(Date.parse(mergedAt))
  )
    return { state, mergedAt, mergeable, mergeStateStatus, headRefOid };
  if (
    state === 'OPEN' &&
    mergedAt === null &&
    mergeable === 'MERGEABLE' &&
    NON_CONFLICTING.has(mergeStateStatus)
  )
    return { state, mergedAt, mergeable, mergeStateStatus, headRefOid };
  return null;
}

export async function confirmZeroDiffPr(taskId: number, target: Worktree, deps = defaults) {
  let stage = 'repository';
  try {
    const { parseOwnerRepo, toOwnerRepoString } = await import('../github/owner-repo');
    const repo = target.repoUrl?.trim()
      ? parseOwnerRepo(target.repoUrl)
      : await deps.readRemote(target.path);
    if (!repo) return unconfirmed(stage);
    const repository = `github.com/${toOwnerRepoString(repo)}`;
    stage = 'github';
    const raw = await deps.gh(
      ['pr', 'view', String(target.prNumber), '--repo', repository, '--json', PR_FIELDS],
      target.path,
    );
    const confirmedAt = new Date().toISOString();
    const pr = parseConfirmedPr(raw, target.prNumber);
    if (!pr) return unconfirmed('pr_state');

    stage = 'worktree_recheck';
    const after = await inspectZeroDiffTarget(taskId, target.path, deps);
    if (after.kind === 'unconfirmed') return after;
    if (
      after.kind !== 'candidate' ||
      after.prNumber !== target.prNumber ||
      after.title !== target.title ||
      after.head !== target.head ||
      after.branch !== target.branch ||
      after.base !== target.base ||
      after.repoUrl !== target.repoUrl
    )
      return unconfirmed(stage);
    if (!target.repoUrl?.trim()) {
      const liveRepo = await deps.readRemote(target.path);
      if (!liveRepo || toOwnerRepoString(liveRepo) !== toOwnerRepoString(repo))
        return unconfirmed('repository_recheck');
    }
    return { kind: 'confirmed' as const, repository, confirmedAt, ...pr };
  } catch (error) {
    return unconfirmed(stage, error);
  }
}

export async function settleZeroDiffConflict(
  input: {
    receipt: CompletionReviewReceipt;
    target: ZeroDiffTarget;
    workflowStatus: string;
    claim?: ZeroDiffClaimBinding;
    sessionId?: number;
  },
  deps = defaults,
): Promise<'not_applicable' | 'blocked' | 'completed'> {
  const { receipt, target, claim, workflowStatus, sessionId } = input;
  if (target.kind === 'not_applicable' && !claim) return 'not_applicable';

  const block = async (reason: string) => {
    await deps.assertCurrent(receipt);
    await deps.block(receipt, `${UNCONFIRMED}: ${reason}`, workflowStatus);
    return 'blocked' as const;
  };
  if (target.kind === 'unconfirmed') return block(target.reason);
  if (
    target.kind !== 'candidate' ||
    (claim &&
      (claim.prNumber !== target.prNumber ||
        claim.sha !== target.head ||
        claim.path !== target.path ||
        claim.title !== target.title ||
        claim.branch !== target.branch))
  )
    return block('verify_claim_worktree_changed');

  const proof = await confirmZeroDiffPr(receipt.taskId, target, deps);
  if (proof.kind === 'unconfirmed') return block(proof.reason);
  if (claim && proof.repository !== claim.repository)
    return block('verify_claim_repository_changed');

  await deps.assertCurrent(receipt);
  const { kind: _kind, ...evidence } = proof;
  await deps.writeEvidence(receipt, workflowStatus, {
    ...evidence,
    prNumber: target.prNumber,
    worktreeHead: target.head,
    filesChanged: 0,
    executionId: receipt.executionId,
    snapshotDigest: receipt.review.snapshotDigest,
    ...(claim ? { runId: claim.runId, measuredSha: claim.sha } : {}),
  });
  const completed = await deps.complete(receipt, sessionId);
  if (!completed.committed && completed.reason !== 'already_completed')
    throw new Error(`競合解消タスクの完了を保留しました: ${completed.reason}`);
  return 'completed';
}
