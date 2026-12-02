/**
 * copilot-action.types
 *
 * Request and result shapes of copilot actions, shared by the service and its action modules.
 */

/** Supported copilot action types. */
export type CopilotActionType =
  | 'analyze'
  | 'execute'
  | 'create_subtasks'
  | 'update_status'
  | 'update_estimate'
  | 'get_execution_status';

export interface CopilotActionRequest {
  action: CopilotActionType;
  taskId: number;
  params?: Record<string, unknown>;
}

export interface CopilotActionResult {
  success: boolean;
  action: CopilotActionType;
  data: unknown;
  message: string;
}
