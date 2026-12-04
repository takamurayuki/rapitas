/**
 * CodexCliAgent — command_execution item display
 *
 * Formats the `item.completed` `command_execution` event of the Codex `--json`
 * stream into log text. Split out of json-event-handler.ts (300-line limit).
 * Not responsible for deciding overall execution success.
 */

import { createLogger } from '../../../config/logger';
import { displayCommand } from './command-display';
import type { ProcessRunnerState } from './process-runner';

const logger = createLogger('codex-cli-agent/json-event-handler');

/**
 * Shape of the `item` payload on official `--json` `item.*` events, per
 * https://github.com/openai/codex/blob/main/sdk/typescript/src/items.ts.
 * Fields beyond `agent_message`/`command_execution` are not implemented
 * (unconfirmed shapes).
 */
export type CodexItemPayload = {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  exit_code?: number;
  status?: 'in_progress' | 'completed' | 'failed';
  aggregated_output?: string;
};

/**
 * Max chars of a failed command's aggregated_output shown inline in the live
 * log — mirrors the stderr tail length used on process close
 * (process-runner.ts's `state.errorBuffer.slice(-4096)`).
 */
const FAILED_COMMAND_OUTPUT_TAIL_LIMIT = 4096;
/**
 * Lines of a failed command's output shown in the execution log. The full
 * tail still goes to the backend log.
 *
 * NOTE: Was the last 4096 chars, so one failed `node --test` put a whole
 * stack trace in the log that Claude Code runs never show (2026-11-21).
 */
const FAILED_COMMAND_DISPLAY_LINES = 5;

/**
 * Format a completed command_execution item and drop it from the active set.
 *
 * @param item - The completed item / 完了したアイテム
 * @param state - Runner state (active command map is updated) / ランナー状態
 * @param logPrefix - Log prefix / ログ用プレフィックス
 * @returns Text to append to the execution log / ログに追記する文字列
 */
export function formatCompletedCommand(
  item: CodexItemPayload,
  state: ProcessRunnerState,
  logPrefix: string,
): string {
  let displayOutput = '';
  const command = typeof item.command === 'string' ? item.command : '(unknown command)';
  const started = typeof item.id === 'string' ? state.activeCodexCommands.get(item.id) : undefined;
  const duration = started ? `${((Date.now() - started.startedAt) / 1000).toFixed(1)}s` : undefined;
  const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
  const failed = exitCode !== undefined ? exitCode !== 0 : item.status === 'failed';
  const exitLabel = exitCode !== undefined ? `exit ${exitCode}` : (item.status ?? 'unknown');
  const label = failed ? 'Command Failed' : 'Command Done';
  // NOTE: Claude Code's shape (`[Tool Done: Bash] (3.8s)`), which the log
  // viewer already shortens to "Bash (3.8s)". The command is on the start
  // line; repeating it here doubled every entry (2026-11-21).
  const detail = failed
    ? [duration, exitLabel].filter(Boolean).join(', ')
    : (duration ?? exitLabel);
  const aggregatedOutput =
    typeof item.aggregated_output === 'string' ? item.aggregated_output : undefined;
  const logFields = {
    command: displayCommand(command),
    commandLength: command.length,
    exitCode,
    aggregatedOutputLength: aggregatedOutput?.length ?? 0,
  };

  // NOTE: this is a log-visibility distinction only — a non-zero exit
  // from a single command must not, by itself, decide the overall
  // AgentExecutionResult.success. That is governed solely by
  // state.turnFailed (see process-runner-close-result.ts).
  displayOutput += `[${failed ? 'Tool Error' : 'Tool Done'}: Bash] (${detail})\n`;
  if (failed) {
    logger.warn(logFields, `${logPrefix} ${label}: ${displayCommand(command)} (${exitLabel})`);
    // NOTE: surfaced inline (tail only) so a failing command's output is
    // visible in the live log at the point of failure, not only on the
    // stderr-tail diagnostic that process-runner.ts logs at process close.
    if (aggregatedOutput) {
      const tail =
        aggregatedOutput.length > FAILED_COMMAND_OUTPUT_TAIL_LIMIT
          ? aggregatedOutput.slice(-FAILED_COMMAND_OUTPUT_TAIL_LIMIT)
          : aggregatedOutput;
      const shown = tail
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .slice(-FAILED_COMMAND_DISPLAY_LINES);
      if (shown.length > 0) displayOutput += `${shown.join('\n')}\n`;
    }
  } else {
    logger.info(logFields, `${logPrefix} ${label}: ${displayCommand(command)} (${exitLabel})`);
  }
  if (typeof item.id === 'string') state.activeCodexCommands.delete(item.id);
  return displayOutput;
}
