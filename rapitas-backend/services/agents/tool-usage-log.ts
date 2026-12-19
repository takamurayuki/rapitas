/**
 * tool-usage-log
 *
 * Shared identity of the `tool_usage` AgentExecutionLog row and the channel
 * that carries each tool result's size from an agent to the orchestrator.
 * Not responsible for adding up or storing the sizes (tool-usage-recorder).
 *
 * NOTE: Dependency-free on purpose: every reader of the log table imports it.
 */

/** `AgentExecutionLog.logType` of the per-execution tool result tally. */
export const TOOL_USAGE_LOG_TYPE = 'tool_usage';

/**
 * Spread into an AgentExecutionLog `where` to skip the tally row: it is a
 * measurement, so it must reach no prompt, judgement or screen.
 */
export const NOT_TOOL_USAGE: { logType: { not: string } } = {
  logType: { not: TOOL_USAGE_LOG_TYPE },
};

/** Receives one tool result: the tool's name and the length of its text. */
export type ToolResultListener = (toolName: string, chars: number) => void;

// NOTE: Keyed by the agent instance, so BaseAgent needs no setter of its own.
const listeners = new WeakMap<object, ToolResultListener>();

/**
 * Register the listener of one agent, replacing an earlier one.
 *
 * @param agent - Agent instance / エージェント
 * @param listener - Callback per tool result / 道具の結果ごとのコールバック
 */
export function setToolResultListener(agent: object, listener: ToolResultListener): void {
  listeners.set(agent, listener);
}

/**
 * Report one tool result. Only the size travels, never the body. Never throws:
 * measuring must not affect the execution.
 *
 * @param agent - Agent that received the result / 結果を受け取ったエージェント
 * @param toolName - Tool name / 道具の名前
 * @param chars - Length of the result text / 結果の文字数
 */
export function notifyToolResult(agent: object, toolName: string, chars: number): void {
  try {
    listeners.get(agent)?.(toolName, chars);
  } catch {
    // Recording is observability only.
  }
}
