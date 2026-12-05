/**
 * Post-Execution Review Pipeline
 *
 * After agent execution completes successfully in a worktree:
 * 1. AI reviews the diff for quality (Ollama free → Haiku fallback)
 * 2. If approved, commits changes and creates a PR
 * 3. Cleans up the worktree only after PR is confirmed created
 *
 * If review finds issues, the worktree is preserved for manual inspection.
 */
import { prisma } from '../../../../config/database';
import { taskCommitSubject } from '../../../../utils/common/task-commit-subject';
import { createLogger } from '../../../../config/logger';
import { createCommit } from '../../../../services/agents/orchestrator/git-operations/core/core-ops';
import { createPullRequest } from '../../../../services/agents/orchestrator/git-operations/pr/branch-pr-ops';
import { notify } from '../../../../services/workflow/auto-merge-notify';
import { runAutomatedVerification } from '../../../../services/agents/verification/automated-verifier';
import { retryOrBlock } from '../../../../services/agents/verification/verification-retry';
import { verificationCrashResult } from '../../../../services/agents/verification/verification-gate';
import { linkAutoCreatedPr } from '../../../../services/github/pr-link';
import {
  findOpenPrForTask,
  claimPrCreationLock,
  releasePrCreationLock,
} from '../../../../services/github/pr-duplicate-guard';
import { resolvePreferredBaseBranch } from '../../../../services/task/task-resolver';
import { isAwaitingRequiredMerge } from '../../../../services/workflow/verify-settle-artifact-recovery';
import { publicationAborted } from '../../../../services/workflow/publication-cancellation-guard';
import { trackPublication } from '../../../../services/workflow/publish/publication-activity';
import { holdForRequiredMerge } from '../../../../services/workflow/required-merge-hold';
import {
  cleanupWorktree,
  execAsync,
  getDiff,
  markTaskDone,
  resolveBaseBranch,
  runAIReview,
} from './post-execution-review-helpers';
import { enforcePlanGate, handleEmptyDiff } from './post-execution-review-blocks';

const log = createLogger('routes:post-execution-review');

interface ReviewParams {
  taskId: number;
  taskTitle: string;
  sessionId: number;
  workDir: string;
  executionDir: string;
  branchName?: string;
  executionOutput?: string;
  /** AgentSession.mode of the run (null if none) — judged by markTaskDone. */
  sessionMode: string | null;
}

/**
 * AI review → commit → PR → cleanup pipeline.
 * Called as fire-and-forget from execute-post-handler.
 *
 * @param params - Execution context / 実行コンテキスト
 */
export function reviewAndCommitWorktree(params: ReviewParams): Promise<void> {
  return trackPublication(params.taskId, () => runReviewAndCommit(params));
}

async function runReviewAndCommit(params: ReviewParams): Promise<void> {
  const { taskId, taskTitle, sessionId, workDir, executionDir } = params;

  log.info({ taskId, executionDir }, 'Starting post-execution review pipeline');

  // Boundary 1/5 — a stop recorded before this pipeline started must not
  // produce a commit, a PR, or a worktree removal (task 895). This path has its
  // OWN commit/PR code, so it does not inherit performAutoCommitAndPR's guards.
  if (await publicationAborted(taskId, 'post_execution_review_entry')) return;

  // 1. Get the diff from the worktree
  const diff = await getDiff(executionDir);
  if (!diff.trim()) {
    await handleEmptyDiff(taskId, sessionId);
    return;
  }

  if (await enforcePlanGate({ taskId, sessionId, executionDir, diffSize: diff.length })) return;

  // 1.5 Automated verification gate — run REAL lint + typecheck + scoped tests
  // (+ plan-scope when a plan exists) on the agent's changes (not the agent's
  // prose claims). Blocks commit/PR (task=blocked, session=failed with
  // evidence) on new failures. Verifier crashes block as unverifiable.
  // Shared with the verify.md auto-PR path. See verification-gate.ts.
  const planContentForScope = await (async () => {
    try {
      const { readWorkflowFile } =
        await import('../../../../services/workflow/workflow-file-utils');
      return (await readWorkflowFile(taskId, 'plan')) || null;
    } catch {
      return null;
    }
  })();
  // The worktree's ACTUAL fork point, not a guess — see automated-verifier.ts's
  // diffBaseRef doc comment (task 506: a guess-only base can misread unrelated
  // pre-existing commits as this task's own out-of-scope/tampering changes).
  // NOTE: theme.defaultBranch, not AgentExecutionConfig.targetBranch alone
  // (task 511: that table is empty for the autonomous pipeline) — this file
  // already resolves theme.defaultBranch separately below for the PR base
  // branch; resolvePreferredBaseBranch centralizes the same lookup here too.
  const preferredBaseBranchForVerify = await resolvePreferredBaseBranch(taskId);
  const verification = await runAutomatedVerification(executionDir, {
    planContent: planContentForScope,
    preferredBaseBranch: preferredBaseBranchForVerify,
    taskId,
  }).catch((err) => {
    log.error({ err, taskId }, 'Automated verification crashed — blocking gate');
    return verificationCrashResult();
  });
  if (!verification.ok) {
    // Self-repair: feed the lint/type errors back to the implementer and re-run
    // on the same worktree; block only after retries are exhausted. After the
    // fix attempt we re-enter this pipeline (onReverify) to re-verify.
    await retryOrBlock({
      taskId,
      sessionId,
      taskTitle,
      executionDir,
      result: verification,
      onReverify: () => reviewAndCommitWorktree(params),
    });
    return;
  }

  // Boundary 2/5 — the verification gate above runs lint/type/tests and can
  // take minutes; a stop during it must not fall through into git.
  if (await publicationAborted(taskId, 'after_verification_gate')) return;

  // 2. AI Review
  const review = await runAIReview(taskTitle, diff);
  if (!review) {
    log.warn({ taskId }, 'AI review returned no result, preserving worktree for manual inspection');
    return;
  }

  if (!review.approved) {
    log.info({ taskId, issues: review.issues }, 'AI review rejected changes, preserving worktree');
    return;
  }

  log.info({ taskId, summary: review.summary }, 'AI review approved');

  // Boundary 3/5 — the last point before this run writes to git (the AI review
  // call above is another multi-minute await).
  if (await publicationAborted(taskId, 'before_commit')) return;

  // 3. Commit
  const commitMsg = review.commitMessage || taskCommitSubject(taskId, taskTitle);
  let commitHash: string;
  try {
    const commitResult = await createCommit(executionDir, commitMsg);
    commitHash = commitResult.hash;
  } catch (commitErr) {
    log.warn({ taskId, err: commitErr }, 'Commit failed, preserving worktree');
    return;
  }

  log.info({ taskId, hash: commitHash }, 'Changes committed');

  // 4. Create PR
  const prBody = [
    `## ${review.summary}`,
    '',
    `Task: #${taskId}`,
    '',
    `自動検証: ${verification ? verification.summary.replace(/^自動検証:\s*/, '') : 'スキップ'}`,
    '',
    '---',
    '🤖 AI-reviewed and auto-committed by Rapitas',
  ].join('\n');

  const prTitle = `[Task-${taskId}] ${taskTitle}`;
  // Base = the task's theme defaultBranch (mirrors the workflow / approval paths).
  // `branchName` is the worktree's HEAD branch, NOT the base — passing it here was
  // the bug that left base unset, so createPullRequest auto-detected and (when
  // origin/develop was not resolvable in the worktree) fell back to main, opening
  // every auto-PR against main and making them conflict with develop.
  const baseBranch = await resolveBaseBranch(taskId);

  // One-open-PR-per-task guard: createPullRequest's own reuse check is
  // branch-scoped (gh pr list --head <branch>) and misses a task's real open
  // PR whenever this run lands on a DIFFERENT branch (recreated worktree,
  // diverged push renamed to <branch>-<sha>). Claim the lock first so two
  // concurrent auto-PR attempts for this task can't both pass the check and
  // each create one.
  // Boundary 4/5 — nothing is published to GitHub after a stop.
  if (await publicationAborted(taskId, 'before_pr')) return;

  const lockClaimed = await claimPrCreationLock(prisma, taskId);
  if (!lockClaimed) {
    log.info(
      { taskId },
      'Another PR-creation attempt is already in flight — preserving worktree, skipping',
    );
    return;
  }

  // Captured OUTSIDE the try so the completion gate below can read it: TS treats
  // an assignment inside try/finally as possibly-unexecuted.
  let publishedPrNumber: number | undefined;
  try {
    const existingOpenPr = await findOpenPrForTask(prisma, taskId);
    if (existingOpenPr) {
      log.info(
        { taskId, prNumber: existingOpenPr.prNumber },
        'Task already has an open PR — reusing instead of creating a new one',
      );
      publishedPrNumber = existingOpenPr.prNumber;
    } else {
      const prResult = await createPullRequest(executionDir, prTitle, prBody, baseBranch);
      if (!prResult.success) {
        // Task-identity mismatch (task 541): the branch's open PR belongs to
        // another task — notify instead of failing silently so the user can
        // resolve the stale branch/PR collision.
        if (prResult.foreignPrDetected) {
          await notify({
            taskId,
            type: 'auto_pr_identity_mismatch',
            title: '自動PR作成を中止しました',
            message: `タスク ${taskId} のブランチには他タスクの PR #${prResult.foreignPrDetected.prNumber} が開いたまま残っているため、誤リンクを避けてPR作成を中止しました。${prResult.foreignPrDetected.prUrl}`,
          });
        }
        log.warn({ taskId, error: prResult.error }, 'PR creation failed, worktree preserved');
        return;
      }

      log.info({ taskId, prUrl: prResult.prUrl, prNumber: prResult.prNumber }, 'PR created');
      publishedPrNumber = prResult.prNumber ?? undefined;

      // Persist + link the PR locally so the task's "PRを開く" button can resolve
      // task → local PR id (otherwise the by-task lookup 404s and nothing happens).
      // The worktree's current branch is the PR head; baseBranch (resolved above) is
      // the theme's default branch the PR targets.
      if (prResult.prNumber != null && prResult.prUrl) {
        let headBranch = 'unknown';
        try {
          const { stdout } = await execAsync('git branch --show-current', {
            cwd: executionDir,
            encoding: 'utf-8',
          });
          headBranch = stdout.trim() || headBranch;
        } catch {
          /* display-only field — a later sync corrects it */
        }
        await linkAutoCreatedPr(prisma, {
          taskId,
          prNumber: prResult.prNumber,
          prUrl: prResult.prUrl,
          title: prTitle,
          headBranch,
          baseBranch,
          workingDirectory: executionDir,
        });
      }
    }
  } finally {
    await releasePrCreationLock(prisma, taskId);
  }

  // Boundary 5/5 — worktree removal is irreversible and destroys the evidence a
  // stopped run must keep for inspection, so it is withheld too.
  if (await publicationAborted(taskId, 'before_worktree_cleanup')) return;

  // 5. Cleanup worktree only after PR is confirmed
  await cleanupWorktree(workDir, executionDir, sessionId);

  // 6. Completion point. When autoMergePR was requested, creating the PR is NOT
  // completion — hold the task at verify_done so the AutoMergeWatcher completes
  // it only after GitHub confirms the merge (task 895). This path is otherwise
  // the one completion route that never consulted the automation policy at all.
  if (await isAwaitingRequiredMerge(taskId).catch(() => true)) {
    // holdForRequiredMerge compare-and-swaps on the workflowStatus we OBSERVED,
    // so read it here rather than assuming: a non-workflow single run carries
    // whatever status its own path last wrote (often null).
    const observed = await prisma.task
      .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
      .catch(() => null);
    await holdForRequiredMerge({
      taskId,
      fromStatus: observed?.workflowStatus ?? null,
      source: 'post-execution-review',
      metadata: { prNumber: publishedPrNumber ?? null },
    });
    log.info(
      { taskId, prNumber: publishedPrNumber },
      'Post-execution review pipeline finished — completion deferred to the auto-merge watcher',
    );
    return;
  }
  await markTaskDone(taskId, { sessionMode: params.sessionMode });

  log.info({ taskId }, 'Post-execution review pipeline completed');
}
