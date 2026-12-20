import type { CompletionReviewReceipt } from '../../../../services/workflow/requirement-replan-commit';
/**
 * FileSave Verify Commit/PR Pipeline
 *
 * The full post-verify automation for a passing verify.md: the initial
 * commit/PR/merge attempt, the history-contamination recovery retry, the
 * PR-required completion gate, staged completion, and the post-completion
 * side effects. Extracted out of verify-commit-pr.ts so callers can register
 * the WHOLE pipeline — not just the initial attempt — as one in-flight
 * Promise (task 657: the initial-attempt-only registration let the
 * WorkflowRunner's 60s settle window expire mid-recovery and report task
 * #653 as blocked 79s before its PR actually landed).
 */

import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { performAutoCommitAndPR, isNoChangeCompletion } from '../../workflow-auto-commit';
import { resolveLandingMode } from '../../../../services/workflow/automation-policy';
import { shouldDeferCompletionForCi } from '../../../../services/workflow/completion-gate';
import { recordTransition } from '../../../../services/workflow/transition-recorder';
import { publicationFailureMetadata } from '../../../../services/workflow/publish/publication-failure-metadata';
import { holdForMissingPr } from './verify-pr-not-created-hold';
import { handleVerifyGateBlocked } from './verify-commit-pr-gate-blocked';
import { runVerifyCompletionSideEffects } from './verify-commit-pr-side-effects';
import { holdPublishWait } from '../../../../services/workflow/github-outage/publish-wait';
import { resolvePrPublication } from './verify-commit-pr-publish-outcome';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Result of the commit/PR completion stage: the (possibly updated) newStatus,
 * whether the task actually completed, and the raw auto-commit/PR result the
 * HTTP response echoes back.
 */
export interface CommitPrCompletionOutcome {
  newStatus?: string;
  taskMarkedDone: boolean;
  autoCommitPRResult: Awaited<ReturnType<typeof performAutoCommitAndPR>>;
}

/**
 * Runs commit/PR/merge, its history-contamination recovery retry, and the
 * completion gates for a `verify_done` task whose verify.md just passed.
 *
 * The returned Promise MUST run inside a registerVerifyCompletion scope
 * (owned by verify-post-save-pipeline.ts, which registers the completion gate
 * + adversarial review + this pipeline as one unit before awaiting any of
 * them) so the WorkflowRunner's verify-settle wait treats the entire
 * post-verify automation as in-flight, not just the first commit/PR call.
 *
 * @param params - taskId / verify.md の保存内容 / 優先ベースブランチ
 * @returns The completion outcome
 */
export async function runVerifyCommitPrPipeline(params: {
  completionReceipt?: CompletionReviewReceipt;
  taskId: number;
  savedContent: string;
  preferredBaseBranchForVerify: string | null;
}): Promise<CommitPrCompletionOutcome> {
  const { taskId, savedContent, preferredBaseBranchForVerify } = params;
  let newStatus: string | undefined = 'verify_done';
  let taskMarkedDone = false;
  const finalize = async (cause: 'verify_passed' | 'verify_no_change_confirmed') => {
    if (!params.completionReceipt) throw new Error('Missing server completion review receipt');
    const { completeReviewedTask } =
      await import('../../../../services/workflow/requirement-replan-commit');
    const completed = await completeReviewedTask(prisma, params.completionReceipt, { cause });
    if (!completed.committed && completed.reason === 'already_completed') return;
    if (!completed.committed) throw new Error(`Reviewed completion held: ${completed.reason}`);
    taskMarkedDone = true;
    newStatus = 'completed';
  };

  const assertCurrent = async () => {
    if (!params.completionReceipt || params.completionReceipt.taskId !== taskId)
      throw new Error('Missing server completion review receipt');
    const { assertReviewedTaskCurrent } =
      await import('../../../../services/workflow/requirement-replan-commit');
    await assertReviewedTaskCurrent(prisma, params.completionReceipt);
  };
  await assertCurrent();
  // Task 2023: a verifier that left a change behind did not confirm "no change".
  const shortcut = await import('../../../../services/workflow/no-change-shortcut/completion');
  if (await shortcut.withdrawIfWorktreeChanged(taskId))
    return { newStatus: 'research_done', taskMarkedDone: false, autoCommitPRResult: {} };
  // #1919: a screen-changing task is checked by a person before its PR; the question is
  // raised and this returns at once (never waits, so the verify-settle window is not held).
  const { gateScreenMockResult } =
    await import('../../../../services/workflow/screen-mock/screen-mock-result-question');
  const resultGate = await gateScreenMockResult({
    taskId,
    completionReceipt: params.completionReceipt,
    preferredBaseBranchForVerify,
  });
  if (resultGate !== 'pass') {
    const stopped = resultGate === 'asked' ? 'awaiting_question' : newStatus;
    return { newStatus: stopped, taskMarkedDone: false, autoCommitPRResult: {} };
  }
  // Task 1732: this path can resume, so a push/PR failure during a GitHub outage waits.
  const publishOptions = { outageWait: { source: 'verify_http' } };
  const commitPrWork = performAutoCommitAndPR(taskId, savedContent, publishOptions).catch((err) => {
    log.warn({ err, taskId }, '[Workflow] Auto-commit/PR threw');
    return {} as Awaited<ReturnType<typeof performAutoCommitAndPR>>;
  });
  let autoCommitPRResult = await commitPrWork;

  // History-contamination recovery (task 539): when the automated gate
  // withheld commit/PR because the out-of-plan files came from branch
  // history, rebuild the worktree and retry ONCE. performAutoCommitAndPR
  // re-reads the latest session's worktreePath, which the recovery updates.
  let gateRecoveryBlocked: 'recovery_already_used' | 'patch_apply_conflict' | null = null;
  if (autoCommitPRResult.verificationBlocked && !autoCommitPRResult.verificationUnverifiable) {
    const { tryRecoverFromHistoryContamination } =
      await import('../../../../services/workflow/worktree-rebuild-recovery');
    const gateWorktreeSession = await prisma.agentSession
      .findFirst({
        where: { config: { taskId }, worktreePath: { not: null } },
        orderBy: { createdAt: 'desc' },
        select: { worktreePath: true },
      })
      .catch(() => null);
    await assertCurrent();
    const recovery = await tryRecoverFromHistoryContamination(
      taskId,
      gateWorktreeSession?.worktreePath,
      preferredBaseBranchForVerify,
    ).catch(
      () =>
        ({ recovered: false }) as Awaited<ReturnType<typeof tryRecoverFromHistoryContamination>>,
    );
    if (recovery.recovered) {
      await assertCurrent();
      autoCommitPRResult = await performAutoCommitAndPR(taskId, savedContent, publishOptions).catch(
        (err) => {
          log.warn({ err, taskId }, '[Workflow] Auto-commit/PR retry after worktree rebuild threw');
          return {} as Awaited<ReturnType<typeof performAutoCommitAndPR>>;
        },
      );
      log.info(
        { taskId, retryBlocked: autoCommitPRResult.verificationBlocked === true },
        '[Workflow] Verification gate re-ran after worktree rebuild recovery',
      );
    } else if (
      recovery.reason === 'recovery_already_used' ||
      recovery.reason === 'patch_apply_conflict'
    ) {
      gateRecoveryBlocked = recovery.reason;
    }
  }

  // Task 1663: a late failure may have bounced the task while publication ran.
  // The published report no longer speaks for it, so write nothing more.
  const bouncedTo = await prisma.task
    .findUnique({ where: { id: taskId }, select: { workflowStatus: true } })
    .then((row) => row?.workflowStatus)
    .catch(() => undefined);
  if (bouncedTo === 'plan_approved' || bouncedTo === 'research_done') {
    return { newStatus: bouncedTo, taskMarkedDone: false, autoCommitPRResult };
  }

  const commit = autoCommitPRResult.autoCommitResult;
  const pr = autoCommitPRResult.autoPRResult;
  const merge = autoCommitPRResult.autoMergeResult;

  if (autoCommitPRResult.verificationBlocked) {
    if (autoCommitPRResult.verificationUnverifiable) {
      // The gate already persisted the blocked task and original evidence.
      // No rebuild, repair budget, receipt refresh or completion is justified
      // when the verification infrastructure could not establish correctness.
      log.warn(
        { taskId, reason: autoCommitPRResult.error },
        '[Workflow] Verification unavailable; retaining blocked task and worktree',
      );
      return { newStatus, taskMarkedDone: false, autoCommitPRResult };
    }
    // The automated gate (lint/typecheck/test/scope) found problems, so
    // commit/PR were withheld. Bounce to the implementer for self-repair
    // (bounded by RAPITAS_MAX_VERIFY_REPAIRS) rather than dead-ending at
    // `blocked`; block only once exhausted. See verify-commit-pr-gate-blocked.ts.
    const gateReason =
      autoCommitPRResult.error ?? '自動検証に失敗しました（lint/型/テスト/スコープ）。';
    const gateOutcome = await handleVerifyGateBlocked({
      taskId,
      gateReason,
      gateRecoveryBlocked,
      savedContent,
    });
    if (gateOutcome.newStatus) newStatus = gateOutcome.newStatus;
  } else {
    // Completion REQUIRES a successfully created PR (user request): a passing
    // verify is no longer enough — the change must reach a PR. Exceptions:
    //   - PR creation was not requested (autoCreatePR off), or
    //   - a PR already exists for this task (app-linked or task.githubPrId).
    const prRequested = autoCommitPRResult.requested
      ? autoCommitPRResult.requested.autoCreatePR
      : true; // requested unset (e.g. threw) → default flow expects a PR
    // Task 1732: judged before the linked-PR fallback — an existing PR proves nothing while a
    // push waits for GitHub or is still unpublished.
    const publication = await resolvePrPublication(taskId, autoCommitPRResult, prRequested);
    const prSatisfied = publication.prSatisfied;

    // No-diff / already-implemented: nothing to PR because the code already
    // satisfies the task — complete as no-change instead of wrongly blocking
    // (mirrors research "## 結論: 修正不要"). Classifier excludes base-branch
    // errors and real committed changes (task 485).
    const noChangeCompletion =
      (publication.state === 'normal' &&
        prRequested &&
        !prSatisfied &&
        isNoChangeCompletion({
          errorBlob: `${pr?.error ?? ''} ${commit?.error ?? ''} ${autoCommitPRResult.error ?? ''}`,
          filesChanged: commit?.filesChanged,
        })) ||
      (await shortcut.shortcutConfirmsNoChange(taskId, publication.state, commit?.filesChanged));

    if (publication.state === 'waiting') {
      // GitHub outage: hold, with no block and no retry count; the resume loop publishes.
      await holdPublishWait({ taskId, source: 'verify_http' });
    } else if (noChangeCompletion) {
      await finalize('verify_no_change_confirmed');
    } else if (prRequested && !prSatisfied) {
      // Verify passed but no PR was produced — do NOT complete. Keep the task
      // actionable (blocked) and surface why, so "完了" always implies a PR.
      const reason =
        pr?.error || commit?.error || autoCommitPRResult.error || 'PRが作成されませんでした';
      // Push output + typed conflict files, so a re-run starts at the conflict stage (task 1821).
      const failure = publicationFailureMetadata(autoCommitPRResult);
      await holdForMissingPr(taskId, reason, { commit: commit?.success, ...failure });
      log.warn(
        {
          taskId,
          prError: pr?.error,
          commitOk: commit?.success,
          error: autoCommitPRResult.error,
          pushOutput: failure.pushOutput,
        },
        '[Workflow] verify passed but no PR created — NOT completing (completion requires a PR).',
      );
    } else {
      // CI-gated completion: when changes land via a PR, completion is NOT at
      // PR creation — `pr` mode completes when the PR's CI goes green, `merge`
      // mode completes when the PR is merged (task 950: a `pr`-mode task used
      // to complete immediately after PR creation, before CI ever ran). The
      // defer-or-complete decision itself lives in completion-gate.ts's
      // shouldDeferCompletionForCi — this pipeline only calls it. The watcher
      // verifies the external result before completing the task.
      // Task 1664: persisted so a later operator-only answer can prove the PR is unchanged.
      const publishedHead = autoCommitPRResult.publishedRevision;
      const landingMode = autoCommitPRResult.requested
        ? resolveLandingMode(autoCommitPRResult.requested)
        : 'none';
      if (
        shouldDeferCompletionForCi(landingMode, {
          indeterminate: autoCommitPRResult.verdict === 'unknown',
        })
      ) {
        // Hold at verify_done (status stays in-progress, NOT done). The watcher
        // completes on CI-green (pr) / merge (merge). Do not fire completion
        // side effects yet (taskMarkedDone stays false).
        await recordTransition({
          taskId,
          fromStatus: 'verify_done',
          toStatus: 'verify_done',
          actor: 'system',
          cause: 'verify_passed_awaiting_ci',
          phase: 'verify',
          metadata: { landingMode, pr: pr?.success, prNumber: pr?.prNumber, publishedHead },
        });
        log.info(
          { taskId, landingMode, prNumber: pr?.prNumber },
          '[Workflow] verify passed + PR created — completion deferred to CI/merge (staged completion).',
        );
      } else {
        await finalize('verify_passed');
        log.info(
          { taskId, commitOk: commit?.success, prOk: pr?.success, mergeOk: merge?.success },
          '[Workflow] verify.md passed AND PR satisfied — task marked done/completed.',
        );
      }
    }
  }

  // Post-completion side effects only when the task ACTUALLY completed (not
  // when it was bounced for self-repair or held for a missing PR).
  // NOTE: Extracted to verify-commit-pr-side-effects.ts — behaviour unchanged.
  if (taskMarkedDone) {
    runVerifyCompletionSideEffects(taskId, savedContent);
  }

  return { newStatus, taskMarkedDone, autoCommitPRResult };
}
