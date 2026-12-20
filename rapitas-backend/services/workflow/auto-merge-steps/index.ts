/**
 * auto-merge-steps
 *
 * Public API of the AutoMergeWatcher's merge and conflict steps.
 */
export { handleMergeConflict } from './conflict';
export { handleGreenPr, mark } from './merge-step';
export { markConflictResolved } from './conflict-resolved';
