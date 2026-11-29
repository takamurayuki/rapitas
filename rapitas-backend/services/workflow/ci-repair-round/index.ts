/**
 * ci-repair-round
 *
 * Barrel for the CI-repair round: publishing the fix before the verifier
 * starts, and telling the verifier which head SHA it may judge CI on.
 */
export {
  pushCiRepairFixIfDue,
  blockCiRepairRound,
  publishCiRepairFixBeforeVerify,
  type CiRepairPublishDeps,
  type CiRepairPublishOutcome,
  type CiRepairPublishResult,
} from './ci-repair-publish';
export {
  selectCiJudgeTarget,
  buildCiRepairJudgeSection,
  loadCiRepairJudgeSection,
  type CiJudgeTarget,
} from './judge-section';
export {
  readCiRepairRound,
  deriveCiRepairRound,
  CI_REPAIR_FIX_PUSHED_CAUSE,
  CI_REPAIR_NO_DIFF_CAUSE,
  CI_REPAIR_PUBLISH_FAILED_CAUSE,
  type CiRepairRoundRecord,
} from './round-state';
