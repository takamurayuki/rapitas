/**
 * verify-round barrel
 *
 * Verifier rounds (task 1583): the scenario table on round 1, the narrowed
 * scope on later rounds, and the late-finding count recorded on every save.
 */
export * from './verify-round';
export { buildVerifyRoundContext } from './verify-round-context';
export {
  defaultVerifyRoundDeps,
  recordVerifyRound,
  recordVerifyRoundInBackground,
  type VerifyRoundDeps,
  type VerifyRoundRecord,
} from './verify-round-io';
