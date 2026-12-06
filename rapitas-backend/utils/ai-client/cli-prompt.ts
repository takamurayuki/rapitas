/**
 * CliPrompt
 *
 * How a system prompt and a conversation are folded into the single stdin
 * prompt the Claude Code CLI receives. Kept apart from the CLI provider so a
 * caller that must know what survives the prompt-size guard (the copilot's
 * note sections) measures the exact text the provider sends, without loading
 * the provider and its process machinery.
 * Not responsible for trimming — see prompt-size-guard.ts.
 */
import type { AIMessage } from './types';

/**
 * Fold system prompt + conversation into a single stdin prompt. Passing text via
 * stdin (not CLI args) avoids all cross-platform shell-quoting hazards.
 *
 * @param messages - Conversation messages / 会話メッセージ
 * @param systemPrompt - Optional system instructions / システム指示（任意）
 * @returns The combined prompt / 結合したプロンプト
 */
export function combinePrompt(messages: AIMessage[], systemPrompt?: string): string {
  const system = systemPrompt || messages.find((m) => m.role === 'system')?.content || '';
  const convo = messages
    .filter((m) => m.role !== 'system')
    .map((m) => (m.role === 'assistant' ? `Assistant: ${m.content}` : m.content))
    .join('\n\n');
  return system ? `${system}\n\n${convo}` : convo;
}
