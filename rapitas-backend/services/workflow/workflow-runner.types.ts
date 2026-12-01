/**
 * workflow-runner.types
 *
 * Type definitions for WorkflowRunner. Extracted from workflow-runner.ts
 * (file-size split); contains no logic.
 */

export interface RunnerStatus {
  isRunning: boolean;
  activeItems: number;
  processedTotal: number;
  pollIntervalMs: number;
}

/**
 * One acquisition of a queue item (task 1618). `claimedAt` is the item's `startedAt` as returned by
 * the dequeue and is never re-read: a re-read could pick up a later acquisition's time.
 */
export interface ItemClaim {
  itemId: number;
  claimedAt: Date | null;
}

export interface ActiveExecution {
  queueItemId: number;
  /** `startedAt` of the claim this execution runs under (not the registration time). */
  claimedAt: Date | null;
  taskId: number;
  startedAt: Date;
  currentPhase: string;
  abortController: AbortController;
}
