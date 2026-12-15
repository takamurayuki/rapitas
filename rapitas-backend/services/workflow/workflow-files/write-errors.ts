/**
 * Workflow Files / Write Errors
 *
 * Errors and the expected-version shape of writeWorkflowFile, which re-exports them.
 */

/** Error thrown when a split parent's verify.md is saved with open subtasks. */
export class OpenSubtasksError extends Error {
  constructor(openIds: number[]) {
    super(
      `verify.md rejected: parent task has non-terminal subtasks (#${openIds.join(', #')}). ` +
        `Parent completion is driven by subtask-completion-handler once every subtask is terminal.`,
    );
    this.name = 'OpenSubtasksError';
  }
}

/** Error thrown when a versioned write finds the file changed since the caller read it. */
export class WorkflowFileVersionConflictError extends Error {
  constructor(taskId: number, fileType: string) {
    super(`${fileType}.md of task ${taskId} changed since it was read — write refused`);
    this.name = 'WorkflowFileVersionConflictError';
  }
}

/** The version a caller read, for {@link writeWorkflowFile}'s optional compare-and-swap. */
export interface WorkflowFileExpectedVersion {
  id: number;
  sha256: string;
  updatedAt: Date;
}
