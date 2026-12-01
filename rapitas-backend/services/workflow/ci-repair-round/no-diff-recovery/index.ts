/**
 * ci-repair-round / no-diff-recovery
 *
 * Barrel for the automatic recovery of a CI-repair round that changed nothing:
 * update the PR branch or re-run the failed jobs before asking a person.
 */
export {
  recoverCiNoDiff,
  resumeRecoveryHold,
  type RecoveryDeps,
  type RecoveryResult,
} from './recovery';
export { interceptCiNoDiffQuestion, isReplaceableQuestion } from './question-intercept';
export {
  isRecoveryResultPending,
  CI_NO_DIFF_RERUN_CAUSE,
  CI_NO_DIFF_UPDATE_CAUSE,
  CI_NO_DIFF_FAILED_CAUSE,
  MAX_NO_DIFF_RECOVERIES_PER_TASK,
} from './records';
