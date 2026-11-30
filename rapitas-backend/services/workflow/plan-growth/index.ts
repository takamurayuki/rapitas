/**
 * Plan Growth
 *
 * Barrel for measuring each plan.md version and for judging and carving out
 * the growth of a re-planned version past its baseline (task 1622).
 */
export {
  measurePlanVersionMetrics,
  parseEstimatedChangedLines,
  type PlanVersionMetrics,
} from './plan-metrics';
export {
  PLAN_VERSION_EVENT,
  withPlanWriteLock,
  recordPlanVersion,
  listPlanVersions,
  type PlanVersionRecord,
  type PlanVersionRecordOutcome,
} from './plan-version-record';
export {
  PLAN_GROWTH_EVENTS,
  planFilesOf,
  planSha,
  recordPlanBaseline,
  readGrowthState,
  type BaselineApprover,
  type GrowthState,
  type PlanBaseline,
} from './plan-baseline';
export {
  GROWTH_HARD_FILE_LIMIT,
  GROWTH_MAX_ADDED_FILES,
  GROWTH_MAX_ADDED_PERCENT,
  GROWTH_MAX_REVISIONS,
  judgePlanGrowth,
  type PlanGrowthVerdict,
} from './plan-growth-judge';
export { judgePurposeDefect, type PurposeDefectVerdict } from './purpose-defect-judge';
export {
  CARVE_OUT_MARKER_PREFIX,
  buildCarveOutVerifierSection,
  carveOutGrowth,
  recoverPendingCarveOuts,
} from './plan-carve-out';
export {
  MAX_CARVE_OUTS,
  PLAN_GROWTH_HOLD_CAUSE,
  evaluatePlanGrowth,
  type PlanGrowthGateVerdict,
} from './plan-growth-gate';
