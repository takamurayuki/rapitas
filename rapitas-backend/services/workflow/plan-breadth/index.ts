/**
 * plan-breadth
 *
 * Keeps the plan's declared files narrow (task 1679). Barrel only.
 */
export { findBroadPatterns, MAX_FILES_PER_PATTERN } from './plan-breadth-check';
export type { BroadPattern } from './plan-breadth-check';
export { applyPlanBreadthGate } from './plan-breadth-gate';
export type { PlanBreadthOutcome } from './plan-breadth-gate';
export { buildPlanBreadthContext, isHeldForBreadth } from './plan-breadth-records';
