/**
 * ci-wait
 *
 * Barrel for the CI-wait flow (task 1554): releasing a theme slot while a PR
 * waits for CI, admitting red-CI repairs ahead of the next selection, and the
 * phase-boundary preemption of a running task.
 */
export {
  CI_WAIT_PHASE,
  handleDeferredOrPreemptedOutcome,
  isReleasedWithoutCompletion,
  isTaskAwaitingCi,
  releaseIfHeldOut,
} from './ci-wait-outcome';
export { admitCiRepairs } from './ci-repair-admission';
export { admitCiRepairsSafely } from './ci-repair-admit-safely';
export { blocksCiWaitOverlap, withCiWaitPrFiles } from './ci-wait-overlap-guard';
export { parkItemIfPreemptedForCiRepair } from './ci-repair-preempt-park';
export {
  countCiRepairsAwaitingThemeSlot,
  isCiRepairAwaitingThemeSlot,
  isRepairItem,
  shouldHoldCiRepairDequeue,
} from './ci-repair-dequeue-gate';
export { requestYieldForRepair, type PreemptReason } from './ci-repair-victim';
export {
  CI_REPAIR_PREEMPT_WAIT_MS,
  getPreemptMark,
  isYieldingForRepair,
  type PreemptMark,
  type PreemptState,
} from './ci-repair-preempt-state';
export {
  findTasksAwaitingCi,
  isPreemptedForCiRepair,
  listThemeTasksAwaitingCi,
  type CiDisplayState,
} from './ci-wait-status';
export { notifyCiRepairPreempted, CI_REPAIR_PREEMPTED_TYPE } from './ci-wait-notifications';
