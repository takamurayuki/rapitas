/**
 * inherit barrel
 *
 * Re-exports what each part of a split inherits.
 */
export {
  BOUNDARY_TABLE_CRITERION,
  boundaryCriteriaField,
  droppedBoundaryRows,
  inheritBoundaryTable,
  withBoundaryCriterion,
  type BoundaryInheritance,
} from './boundary-table';
export {
  readFitDecisions,
  childDescription,
  decisionText,
  parentExclusion,
  type ParentExclusion,
} from './split-inheritance';
