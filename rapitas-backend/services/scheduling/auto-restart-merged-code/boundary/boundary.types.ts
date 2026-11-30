/**
 * BoundaryTypes
 *
 * Shapes shared by the restart paths in this directory. Declared here so these
 * modules never import the route that builds the real snapshot.
 */

/** The fields of the agent system snapshot the restart gates read. */
export interface SystemSnapshot {
  activeExecutionsDegraded: boolean;
  isShuttingDown: boolean;
  activeExecutions: number;
  runningExecutions: number;
  queueDepth: number;
  dispatchableQueueDepth?: number;
}

/** Mutable bookkeeping the scheduler keeps between evaluations. */
export interface SchedulerRunState {
  /**
   * The last reason a boundary restart was declined, so the record is written
   * once per reason rather than once per poll.
   */
  lastBoundaryWaitReason: string | null;
  /**
   * Consecutive polls that found a batched merge waiting on an idle system.
   * Reset the moment anything is running, so it only counts genuine quiet.
   */
  idlePollsWithBatchedMerge: number;
}
