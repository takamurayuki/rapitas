/**
 * Knowledge sleep (barrel)
 *
 * Public API of the nightly knowledge-sleep stages: outcome reconsolidation,
 * stale-reference marking and similar-entry merge.
 */
export { runKnowledgeSleep } from './nightly';
export type { SleepRunSummary, SleepStages } from './nightly';
export { runOutcomeReconsolidation } from './outcome-reconsolidation';
export type { OutcomeReconResult } from './outcome-reconsolidation';
export { runSimilarMerge } from './similar-merge';
export type { SimilarMergeResult } from './similar-merge';
export { runStaleReferenceCheck } from './stale-reference';
export type { StaleReferenceResult } from './stale-reference';
