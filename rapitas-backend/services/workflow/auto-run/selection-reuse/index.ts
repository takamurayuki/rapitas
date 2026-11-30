/**
 * selection-reuse
 *
 * Public entry of the candidate-selection reuse (task 1673): reuse a theme's
 * "nothing selectable" result while every input it was judged on is unchanged.
 */
export {
  selectWithReuse,
  configureSelectionReuse,
  resetSelectionReuse,
  WORKTREE_RECHECK_MS,
  type SelectWithReuseArgs,
} from './selection-reuse-cache';
export {
  readSelectionFingerprint,
  type FingerprintInput,
  type FingerprintScope,
  type SelectionFingerprint,
} from './selection-fingerprint';
export {
  emptyFilterFacts,
  noOpponentReuseContext,
  type FilterFacts,
  type FilterReuseContext,
  type ImportFact,
  type ReuseOpponent,
} from './selection-reuse-types';
