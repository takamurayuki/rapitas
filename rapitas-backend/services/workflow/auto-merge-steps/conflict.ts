/**
 * auto-merge conflict step
 *
 * Files and bounds the conflict-resolution task for a DIRTY PR. NOT responsible
 * for deciding when to merge — the AutoMergeWatcher calls this.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { fileConflictResolutionTask } from '../../github/conflict-task';
import { resolveIntegrationId } from '../../github/pr-link';
import { countWithFailClosed } from '../../../utils/database/fail-closed-count';
import { readMergeState } from '../auto-merge-checks';
import { markExhausted } from '../auto-merge-exhaustion';
import { notify } from '../auto-merge-notify';
import type { Candidate } from '../auto-merge-candidates';

const log = createLogger('workflow:auto-merge-watcher');

/**
 * File a conflict-resolution task at most this many times for one PR before
 * giving up and blocking for manual review. Each re-file happens only AFTER the
 * prior conflict task finished without making the PR mergeable, so this bounds a
 * genuinely-unresolvable conflict instead of re-filing forever.
 */
const MAX_CONFLICT_RETRIES = 2;

/**
 * When a CI-green PR fails to merge because of a real CONFLICT (GitHub
 * mergeStateStatus DIRTY), automatically file the "PR #N の競合を解消" agent task
 * so auto-run resolves it on the PR branch — then a later tick re-merges the now
 * CLEAN PR with no human step. Deduped (one active task per PR) and bounded
 * (MAX_CONFLICT_RETRIES re-files before parking as exhausted for manual review).
 *
 * @param c - The auto-merge candidate. / 自動マージ候補
 * @param mergeError - The merge failure message (for the blocked note). / マージ失敗理由
 * @param mark - Records a transition (passed in to avoid an import cycle). / 遷移の記録
 * @returns true when the conflict path handled this (caller returns). / 競合処理したか
 */
export async function handleMergeConflict(
  c: Candidate,
  mergeError: string | undefined,
  mark: (taskId: number, cause: string, reason: string) => Promise<void>,
): Promise<boolean> {
  const ghState = await readMergeState(c.cwd, c.prNumber);
  // DIRTY is GitHub's "the PR has merge conflicts" state. Any other failure
  // (e.g. branch protection, permissions) is NOT a conflict — let the caller
  // block it for manual review.
  if (ghState !== 'DIRTY') return false;

  // FAIL CLOSED: a count error must not read as "0 prior conflict-filings" —
  // that would re-file a conflict-resolution task on every DB hiccup instead
  // of respecting MAX_CONFLICT_RETRIES, the exact unbounded re-filing this
  // bound exists to prevent (see the multi-day PR #287 spin noted below).
  const conflictAttempts = await countWithFailClosed(
    prisma.workflowTransition.count({
      where: { taskId: c.taskId, cause: 'auto_merge_conflict_filed' },
    }),
    MAX_CONFLICT_RETRIES,
    log,
    { taskId: c.taskId, prNumber: c.prNumber },
    'auto-merge-conflict-retries',
  );
  if (conflictAttempts >= MAX_CONFLICT_RETRIES) {
    // Park as exhausted (terminal until the PR head changes). A windowed
    // `auto_merge_blocked` mark here recycled forever: the 30-min retry window
    // re-admitted the candidate, the attempt cap re-hit, and the same
    // notification re-fired every cooldown for days (observed: task 363 / PR
    // #287 spinning 3+ days).
    await markExhausted(
      c.taskId,
      c.prNumber,
      c.cwd,
      `conflict unresolved after ${conflictAttempts} attempts: ${mergeError ?? ''}`,
    );
    await notify({
      taskId: c.taskId,
      type: 'auto_merge_conflict_unresolved',
      title: '自動マージ保留（競合未解消）',
      message: `PR #${c.prNumber} の競合が自動解消の上限まで解消できませんでした。手動で確認してください。競合を解消してpushすると自動マージを再開します。`,
    });
    return true;
  }

  // Need the PR's head branch + title to author the resolution instructions.
  // MUST scope by the repo behind c.cwd, not prNumber alone — RAPITAS tracks
  // multiple projects' PRs in one table, and prNumber collides across repos
  // (e.g. two different projects each having their own PR #8). An unscoped
  // findFirst previously picked whichever repo's row happened to match,
  // authoring instructions with a completely unrelated branch/title.
  const integrationId = await resolveIntegrationId(prisma, null, c.cwd);
  if (integrationId == null) {
    log.warn(
      { taskId: c.taskId, prNumber: c.prNumber, cwd: c.cwd },
      "[auto-merge] Could not resolve the GitHub integration for this candidate's repo — refusing to author conflict-resolution instructions from an unscoped PR lookup",
    );
    return false;
  }
  const prRow = await prisma.gitHubPullRequest
    .findFirst({
      where: { prNumber: c.prNumber, integrationId },
      select: { title: true, headBranch: true, baseBranch: true },
    })
    .catch(() => null);
  if (!prRow?.headBranch) {
    // Can't author instructions without the head branch — fall back to block.
    return false;
  }

  const themeRow = await prisma.task
    .findUnique({ where: { id: c.taskId }, select: { themeId: true } })
    .catch(() => null);

  const filed = await fileConflictResolutionTask(
    {
      prNumber: c.prNumber,
      title: prRow.title || c.taskTitle,
      baseBranch: prRow.baseBranch || c.baseBranch,
      headBranch: prRow.headBranch,
    },
    c.cwd,
    themeRow?.themeId ?? null,
  );

  if (filed.created) {
    // Non-terminal mark: bounds re-files AND lets the next tick re-merge.
    await mark(c.taskId, 'auto_merge_conflict_filed', `filed conflict task #${filed.taskId}`);
    await notify({
      taskId: c.taskId,
      type: 'auto_merge_conflict_filed',
      title: '競合を自動解消中',
      message: `PR #${c.prNumber} にマージ競合を検出。解消タスク#${filed.taskId}を自動起票しました。解消後に自動マージします。`,
    });
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, conflictTaskId: filed.taskId },
      '[auto-merge] Conflict detected — filed resolution task, will re-merge when CLEAN',
    );
    return true;
  }
  if (filed.taskId) {
    // An active conflict task is still resolving — wait, re-merge next tick.
    return true;
  }
  // Creation failed — let the caller block it.
  return false;
}
