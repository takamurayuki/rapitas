/**
 * self-check barrel
 *
 * The implementer's self-check before the verifier (task 1583): the cheap
 * advisory self-review, the pure handoff decision, its records and the hold.
 */
export * from './self-review-runner';
export * from './self-check-handoff';
export * from './self-check-question';
export * from './self-check-record';
export {
  applySelfCheckHandoff,
  defaultSelfCheckDeps,
  evaluateHandoff,
  type SelfCheckDeps,
} from './self-check-apply';
