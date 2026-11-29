/**
 * Supervision services barrel
 *
 * Public API of the supervision acceptance gate (task 904) and the human-decision inbox (task 1537).
 */
export * from './supervision-events';
export {
  GATE_MUTATION_PATHS,
  isGateMutationPath,
  readLastGateMutation,
  selectGateMutationPaths,
} from './gate-mutation-paths';
export {
  classifyTransition,
  flushPendingInterventions,
  getInterventionWriteHealth,
  hasInterventionWriteFailure,
  listInterventions,
  recordCompletionGateViolation,
  recordIntervention,
  syncInterventionsFromTransitions,
} from './intervention-detector';
export {
  detectAndRecordGap,
  findSilences,
  listObservationGaps,
  readRecentHeartbeats,
  sumGapMsWithin,
} from './observation-gap-detector';
export { classifyTaskLanding, LANDING_CLASSES, type LandingClass } from './task-landing-classifier';
export { gatherTaskLandingEvidence, isFailureCause } from './task-landing-evidence';
export { calculateStreak, REQUIRED_STREAK_HOURS, REQUIRED_STREAK_TASKS } from './streak-calculator';
export {
  assessKnowledgeReuseEvidence,
  readLatestKnowledgeReuseEval,
  recordKnowledgeReuseEval,
} from './knowledge-reuse-comparison';
export {
  evaluateAcceptance,
  readAcceptanceStatus,
  refreshAcceptanceSnapshot,
} from './acceptance-status-service';
export {
  emitHeartbeat,
  getSupervisionHeartbeatScheduler,
  startSupervisionHeartbeatScheduler,
  stopSupervisionHeartbeatScheduler,
} from './supervision-heartbeat-scheduler';
export { listDecisions, collectDecisions } from './decision-inbox';
export {
  getDecisionList,
  requestDecisionInboxReconcile,
  startDecisionInboxScheduler,
  stopDecisionInboxScheduler,
  syncDecisionInbox,
} from './decision-inbox-service';
export { findPendingDecisionKinds } from './decision-inbox-task-check';
export { questionNeedsHuman } from './decision-inbox-question';
export {
  DECISION_KINDS,
  type DecisionItem,
  type DecisionKind,
  type DecisionList,
} from './decision-inbox-types';
