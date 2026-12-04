/**
 * github-outage/publish-resume-checks
 *
 * The checks and records around one resumed publication (task 1732): a missing worktree, an
 * overridden publication that changed, and the fresh merge hold. Not responsible for publishing
 * (publish-resume.ts).
 */
import type { OpenPublishWait, OverrideWaitMeta } from './publish-wait-records';

/**
 * Re-read right before a resumed publication acts: has anything arrived since the first check?
 *
 * NOTE: Reads state, not newer transitions — the gate run by the resume records its own.
 *
 * @param wait - Wait being resumed / 再開中の待ち
 * @returns False when the wait closed, or the task was excluded, stopped, held, moved or has a
 *   live execution; also false when unreadable / 公開してよければ true
 */
export async function mayStillPublish(wait: OpenPublishWait): Promise<boolean> {
  const { taskId } = wait;
  try {
    const [{ prisma }, records, cancel, live, holdState] = await Promise.all([
      import('../../../config/database'),
      import('./publish-wait-records'),
      import('../publication-cancellation-guard'),
      import('../workflow-reconciler-undispatchable'),
      import('../review-hold-state'),
    ]);
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true, workflowStatus: true, haltReason: true, autoRunExcluded: true },
    });
    const expected =
      wait.metadata.stage === 'verify' ? 'verify_done' : wait.metadata.workflowStatus;
    if (!task || task.autoRunExcluded || task.haltReason) return false;
    if (task.status !== 'in-progress' || task.workflowStatus !== expected) return false;
    if (!(await records.isPublishWaitOpen(prisma, taskId))) return false;
    if (await cancel.isLatestExecutionCancelled(taskId)) return false;
    if (await live.hasLiveExecution(taskId)) return false;
    return (await holdState.probeReviewHold(taskId)).state === 'clear';
  } catch {
    return false;
  }
}

/**
 * Block a task whose worktree is gone: the PR-only retry takes it from there.
 *
 * @param taskId - Waiting task / 待っているタスク
 */
export async function blockMissingWorktree(taskId: number): Promise<void> {
  const [{ prisma }, { writeBlockedTask }, { recordTransition }] = await Promise.all([
    import('../../../config/database'),
    import('../blocked-task-write'),
    import('../transition-recorder'),
  ]);
  await writeBlockedTask(prisma, taskId);
  await recordTransition({
    taskId,
    fromStatus: 'verify_done',
    toStatus: 'verify_done',
    actor: 'system',
    cause: 'verify_pr_not_created',
    phase: 'verify',
    metadata: { publishResume: true, reason: '公開する worktree が見つかりません' },
    invariantViolation: true,
    invariantMessage: '検証通過後にPRが作成されませんでした。PR作成成功まで完了にしません。',
  });
}

/**
 * Why an overridden publication no longer matches what the human approved.
 *
 * @param taskId - Waiting task / 待っているタスク
 * @param worktree - Worktree publication would use / 公開に使う worktree
 * @param override - What the human approved / 人が認めた対象
 * @param isTreeClean - Reads the working tree / 作業ツリーの確認
 * @returns The mismatch, or null / 不一致の理由（一致なら null）
 */
export async function overrideDrift(
  taskId: number,
  worktree: string,
  override: OverrideWaitMeta,
  isTreeClean: (cwd: string) => Promise<boolean>,
): Promise<string | null> {
  if (worktree !== override.binding.worktreePath) {
    return '公開に使う worktree が上書きの対象と異なります';
  }
  const [{ committedTreeIdentity }, { readVerifySha256 }] = await Promise.all([
    import('../publish/workflow-auto-commit-tree-identity'),
    import('../verify-jury-completion'),
  ]);
  const tree = await committedTreeIdentity(worktree);
  if (!tree || tree !== override.committedTreeIdentity) return '上書きした後に差分が変わりました';
  if ((await readVerifySha256(taskId)) !== override.binding.verifySha256) {
    return '上書きした後に verify.md が変わりました';
  }
  return (await isTreeClean(worktree)) ? null : '上書きした後に未コミットの変更があります';
}

/**
 * The pre-publication hold must not stand for the published commit's merge wait.
 *
 * @param taskId - Published task / 公開したタスク
 * @param since - When this resume started / 再開した時刻
 */
export async function recordFreshMergeHold(taskId: number, since: Date): Promise<void> {
  const [{ prisma }, { AWAITING_REQUIRED_MERGE_CAUSE }, { recordTransition }] = await Promise.all([
    import('../../../config/database'),
    import('../awaiting-ci'),
    import('../transition-recorder'),
  ]);
  const fresh = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: AWAITING_REQUIRED_MERGE_CAUSE, createdAt: { gte: since } },
    select: { id: true },
  });
  if (fresh) return;
  await recordTransition({
    taskId,
    fromStatus: 'verify_done',
    toStatus: 'verify_done',
    actor: 'system',
    cause: AWAITING_REQUIRED_MERGE_CAUSE,
    phase: 'verify',
    metadata: { source: 'publish_resume', publishResume: true },
  });
}
