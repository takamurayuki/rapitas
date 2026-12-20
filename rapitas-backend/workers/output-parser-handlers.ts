/**
 * Output Parser Handlers
 *
 * Processes individual JSON lines from Claude CLI stdout and dispatches
 * structured messages back to the main thread via a postResult callback.
 * Not responsible for worker state (lineBuffer, activeTools) or message routing.
 */

import { detectQuestionFromToolCall } from '../services/agents/question-detection';
import { formatToolInfo } from './output-parser-parsers';
import { extractToolUses } from '../services/agents/providers/stream-event-parser';
import {
  processResultEvent,
  processSystemEvent,
  processUserMessage,
  type ParsedJsonMessage,
  type PostResultFn,
  type ToolInfo,
} from './output-parser-events';

export type { PostResultFn, ToolInfo } from './output-parser-events';
export type { WorkerToolResult } from './output-parser-types';

export interface WorkerToolUse {
  id: string;
  name: string;
  info: string;
  isFileModifying: boolean;
}

// NOTE: WaitingQuestionState mirrors the worker protocol shape; not exported from output-parser-types.ts.
// HACK: The detectionResult is cast via unknown because detectQuestionFromToolCall returns a
//       superset of the legacy WaitingQuestionState wire shape used by the main thread.
export type WaitingQuestionState = Record<string, unknown> & { questionText: string };

export const FILE_MODIFYING_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);
// NOTE: AskUserQuestion stays out of activeTools (that would change the display),
// so its ids are kept apart to name its result.
const questionToolIds = new WeakMap<Map<string, ToolInfo>, Set<string>>();
// Result ids already measured, so a re-sent tool_result is not counted twice.
const measuredResultIds = new WeakMap<Map<string, ToolInfo>, Set<string>>();

/**
 * Parses a single JSON line and dispatches to the appropriate handler.
 * Non-JSON lines are forwarded as raw-output unless they match known Windows noise patterns.
 *
 * @param line - A single line from Claude CLI stdout / Claude CLI stdoutの1行
 * @param activeTools - Shared map of in-flight tool calls / 進行中のツールコールの共有マップ
 * @param config - Worker config / ワーカー設定
 * @param postResult - Send-to-main-thread callback / メインスレッドへの送信コールバック
 */
export function processLine(
  line: string,
  activeTools: Map<string, ToolInfo>,
  config: { logPrefix?: string; timeoutSeconds: number },
  postResult: PostResultFn,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;

  try {
    const json: ParsedJsonMessage = JSON.parse(trimmed);
    const prefix = config.logPrefix || '[Worker]';

    switch (json.type) {
      case 'assistant':
        processAssistantMessage(json, prefix, activeTools, config, postResult);
        break;
      case 'user':
        {
          const measured = measuredResultIds.get(activeTools) ?? new Set<string>();
          measuredResultIds.set(activeTools, measured);
          processUserMessage(
            json,
            activeTools,
            questionToolIds.get(activeTools),
            measured,
            postResult,
          );
        }
        break;
      case 'result':
        processResultEvent(json, postResult);
        break;
      case 'system':
        processSystemEvent(json, prefix, postResult);
        break;
      default:
        // Unknown event type — silently ignore
        break;
    }
  } catch {
    // JSON parsing failed: filter unnecessary lines
    if (
      !trimmed ||
      /^Active code page:/i.test(trimmed) ||
      /^Current code page:/i.test(trimmed) ||
      /^chcp\s/i.test(trimmed)
    ) {
      return;
    }
    // Output non-JSON lines as-is
    postResult({
      type: 'raw-output',
      displayOutput: line + '\n',
    });
  }
}

/** Handles assistant-type JSON events (text blocks and tool_use blocks). */
function processAssistantMessage(
  json: ParsedJsonMessage,
  prefix: string,
  activeTools: Map<string, ToolInfo>,
  config: { logPrefix?: string; timeoutSeconds: number },
  postResult: PostResultFn,
): void {
  let displayOutput = '';
  const toolUses: WorkerToolUse[] = [];
  let hasFileModifying = false;

  if (json.message?.content) {
    for (const block of json.message.content) {
      if (block.type === 'text' && block.text) {
        displayOutput += block.text;
      } else if (block.type === 'tool_use') {
        if (block.name === 'AskUserQuestion') {
          if (block.id) {
            const ids = questionToolIds.get(activeTools) ?? new Set<string>();
            questionToolIds.set(activeTools, ids.add(block.id));
          }
          const detectionResult = detectQuestionFromToolCall(
            block.name,
            block.input,
            config.timeoutSeconds,
          );

          displayOutput += `\n[Question] ${detectionResult.questionText}\n`;

          postResult({
            type: 'question-detected',
            detectionResult: detectionResult as unknown as WaitingQuestionState & {
              questionText: string;
            },
            displayOutput: `\n[Question] ${detectionResult.questionText}\n`,
          });
        } else {
          const toolName = block.name ?? '';
          const toolInfo = formatToolInfo(toolName, block.input);
          displayOutput += `\n[Tool: ${toolName}] ${toolInfo}\n`;

          if (FILE_MODIFYING_TOOLS.has(toolName)) {
            hasFileModifying = true;
          }

          if (block.id) {
            activeTools.set(block.id, {
              name: toolName,
              startTime: Date.now(),
              info: toolInfo,
            });

            toolUses.push({
              id: block.id,
              name: toolName,
              info: toolInfo,
              isFileModifying: FILE_MODIFYING_TOOLS.has(toolName),
            });
          }
        }
      }
    }
  }

  if (hasFileModifying) {
    postResult({
      type: 'tool-tracking',
      hasFileModifyingToolCalls: true,
    });
  }

  if (displayOutput) {
    postResult({
      type: 'assistant-message',
      displayOutput,
      toolUses,
      // NOTE: Raw inputs ride along so the main thread can judge operations
      // against the plan; formatToolInfo's `info` is truncated for display.
      toolCalls: extractToolUses(json as unknown as Record<string, unknown>),
    });
  }
}
