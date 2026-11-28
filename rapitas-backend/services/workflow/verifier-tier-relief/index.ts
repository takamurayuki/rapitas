/**
 * verifier-tier-relief
 *
 * Public entry of the below-tier verifier relief (task 1589): the relief
 * decision and its verdict record, and the ledger / comparison notice read by
 * the daily report. Not responsible for the eligibility judgement itself
 * (../verifier-eligibility.ts).
 */
export {
  TIER_VERDICT_EVENT,
  evaluateTierRelief,
  recordTierVerdict,
  type TierJudgementRef,
  type TierReliefResult,
  type TierVerdictRecord,
} from './relief-gate';
export {
  bothReviewerSeatsAnswered,
  evaluateJuryForRelief,
  evaluateMeasuredForRelief,
  type ReliefCheck,
} from './relief-conditions';
export {
  STANDARD_PASS_COMPARISON_THRESHOLD,
  aggregateTierLedger,
  loadTierLedger,
  type TierBucket,
  type TierLedger,
  type TierProblem,
  type TierProblemKind,
  type TierVerdictRow,
} from './relief-ledger';
export {
  TIER_COMPARISON_NOTIFIED_EVENT,
  TIER_COMPARISON_TITLE,
  notifyTierComparisonIfDue,
  renderTierRows,
} from './relief-notify';
