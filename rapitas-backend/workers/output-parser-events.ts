/**
 * Output Parser Events
 *
 * Handlers of the `user` (tool results), `result` and `system` stream-json
 * events, and the shapes they share with output-parser-handlers, which keeps
 * line parsing and the `assistant` events.
 */
import type { WorkerToolResult } from './output-parser-types';

export interface ToolInfo {
  name: string;
  startTime: number;
  info: string;
}

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
  is_error?: boolean;
  tool_use_id?: string;
  /** Body of a tool_result: a string or an array of blocks. */
  content?: unknown;
}

export interface ParsedJsonMessage {
  type: string;
  subtype?: string;
  message?: {
    content?: ContentBlock[];
  };
  result?: unknown;
  duration_ms?: number;
  duration_api_ms?: number;
  cost_usd?: number;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      costUSD?: number;
    }
  >;
  session_id?: string;
  error?: string;
  /** CLI session's total assistant turn count — equals LLM API call count. */
  num_turns?: number;
  // NOTE: json.message could also be a string in system error events
  [key: string]: unknown;
}

export type PostResultFn = (msg: Record<string, unknown>) => void;

/** Length of a tool result's text; images and other non-text blocks count as 0. */
function countResultChars(content: unknown): number {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce(
    (sum: number, block: { type?: unknown; text?: unknown } | null) =>
      sum + (block?.type === 'text' && typeof block.text === 'string' ? block.text.length : 0),
    0,
  );
}

/**
 * Handles user-type JSON events (tool_result blocks).
 *
 * @param json - Parsed event / 解析済みイベント
 * @param activeTools - In-flight tool calls / 進行中のツールコール
 * @param questionToolIds - In-flight AskUserQuestion ids / 回答待ちの質問のID
 * @param measuredIds - Result ids already measured (updated) / 計測済みの結果ID
 * @param postResult - Send-to-main-thread callback / 送信コールバック
 */
export function processUserMessage(
  json: ParsedJsonMessage,
  activeTools: Map<string, ToolInfo>,
  questionToolIds: Set<string> | undefined,
  measuredIds: Set<string>,
  postResult: PostResultFn,
): void {
  let displayOutput = '';
  const toolResults: WorkerToolResult[] = [];

  if (json.message?.content) {
    for (const block of json.message.content) {
      if (block.type === 'tool_result') {
        const toolId = block.tool_use_id;
        const activeTool = toolId ? activeTools.get(toolId) : undefined;
        const isQuestion = !!toolId && !!questionToolIds?.delete(toolId);
        const toolName = activeTool?.name ?? (isQuestion ? 'AskUserQuestion' : 'unknown');

        if (activeTool) {
          const duration = ((Date.now() - activeTool.startTime) / 1000).toFixed(1);
          displayOutput += block.is_error
            ? `[Tool Error: ${activeTool.name}] (${duration}s)\n`
            : `[Tool Done: ${activeTool.name}] (${duration}s)\n`;
          activeTools.delete(toolId!);
        } else {
          const toolIdShort = toolId ? `ID: ${toolId.substring(0, 8)}...` : '';
          displayOutput += block.is_error
            ? `[Tool Error ${toolIdShort}]\n`
            : `[Tool Done ${toolIdShort}]\n`;
        }

        const resent = !!toolId && measuredIds.has(toolId);
        if (toolId) measuredIds.add(toolId);

        toolResults.push({
          toolUseId: toolId || '',
          isError: !!block.is_error,
          toolName,
          ...(!resent && { chars: countResultChars(block.content) }),
        });
      }
    }
  }

  if (displayOutput) {
    postResult({
      type: 'user-message',
      displayOutput,
      toolResults,
    });
  }
}

/** Handles result-type JSON events (execution summary). */
export function processResultEvent(json: ParsedJsonMessage, postResult: PostResultFn): void {
  let displayOutput = '';

  // NOTE: stream-json emits `total_cost_usd`; the older `cost_usd` field is kept
  // as a fallback for any non-stream payloads we may also process here.
  const costUsd = json.total_cost_usd ?? json.cost_usd;

  if (json.result !== undefined) {
    const duration = json.duration_ms ? ` (${(json.duration_ms / 1000).toFixed(1)}s)` : '';
    const cost = costUsd ? ` $${costUsd.toFixed(4)}` : '';
    displayOutput += `\n[Result: ${json.subtype || 'completed'}${duration}${cost}]\n`;
    if (json.result && typeof json.result === 'string') {
      displayOutput += json.result + '\n';
    }
  }

  const usage = json.usage
    ? {
        inputTokens: json.usage.input_tokens ?? 0,
        outputTokens: json.usage.output_tokens ?? 0,
        cacheReadInputTokens: json.usage.cache_read_input_tokens ?? 0,
        cacheCreationInputTokens: json.usage.cache_creation_input_tokens ?? 0,
      }
    : undefined;

  const modelUsage = json.modelUsage
    ? Object.fromEntries(
        Object.entries(json.modelUsage).map(([model, m]) => [
          model,
          {
            inputTokens: m.inputTokens ?? 0,
            outputTokens: m.outputTokens ?? 0,
            cacheReadInputTokens: m.cacheReadInputTokens ?? 0,
            cacheCreationInputTokens: m.cacheCreationInputTokens ?? 0,
            costUsd: m.costUSD ?? 0,
          },
        ]),
      )
    : undefined;

  // NOTE: num_turns is the assistant turn count for this session — equals LLM API call count.
  const numTurns = typeof json.num_turns === 'number' ? json.num_turns : undefined;

  postResult({
    type: 'result-event',
    displayOutput,
    subtype: json.subtype,
    durationMs: json.duration_ms,
    durationApiMs: json.duration_api_ms,
    costUsd,
    result: typeof json.result === 'string' ? json.result : undefined,
    usage,
    modelUsage,
    numTurns,
  });
}

/** Handles system-type JSON events (init, error, info). */
export function processSystemEvent(
  json: ParsedJsonMessage,
  prefix: string,
  postResult: PostResultFn,
): void {
  let displayOutput = '';
  let sessionId: string | undefined;

  if (json.subtype === 'init' && json.session_id) {
    sessionId = json.session_id;
  }

  if (json.subtype === 'error') {
    const errorMsg = typeof json.message === 'string' ? json.message : json.error || 'unknown';
    displayOutput = `[System Error: ${errorMsg}]\n`;
  } else {
    displayOutput = `[System: ${json.subtype || 'info'}]\n`;
  }

  postResult({
    type: 'system-event',
    subtype: json.subtype || 'info',
    sessionId,
    errorMessage:
      json.subtype === 'error'
        ? typeof json.message === 'string'
          ? json.message
          : json.error
        : undefined,
    displayOutput,
    sessionMismatchWarning: undefined,
  });
}
