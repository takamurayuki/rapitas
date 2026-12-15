/**
 * CopilotNoteFit
 *
 * Keeps the NOTE-DATA block inside what the Claude CLI route actually sends
 * (nav78 design §2.4 / §2.5). That route folds system prompt and messages
 * into one prompt and prompt-size-guard cuts its tail at the input ceiling;
 * the notes sit near the tail, so a cut could remove a section — or half of
 * one — while its reference still says it was passed. Here whole sections
 * (each with its reference) are dropped from the last note backwards until
 * every remaining section ends inside the part the guard keeps.
 *
 * Not responsible for choosing notes or for the guard itself.
 */
import type { AIMessage } from '../../utils/ai-client/types';
import { getAuxAiMode } from '../../utils/ai-client/aux-ai-mode';
import { combinePrompt } from '../../utils/ai-client/cli-prompt';
import { keptPromptChars } from '../../utils/ai-client/prompt-size-guard';
import { keepFirstNotes, type NoteMemorySelection } from './copilot-note-memory';

/** The model input a selection produces. */
export interface RenderedInput {
  messages: AIMessage[];
  systemPrompt: string;
}

/**
 * Drop trailing note sections until the rest survive the CLI's input ceiling.
 * Other routes do not trim the input, so the selection is returned as is.
 *
 * @param selection - The re-checked selection / 再確認後の選択
 * @param render - Builds the model input for a (trimmed) selection / 選択からモデル入力を作る
 * @param maxTokens - Ceiling override; the guard's configured one when omitted / 上限（省略時は設定値）
 * @returns The selection whose every section reaches the model / すべての区画が届く選択
 */
export function fitNotesToCliPrompt(
  selection: NoteMemorySelection,
  render: (selection: NoteMemorySelection) => RenderedInput,
  maxTokens?: number,
): NoteMemorySelection {
  if (selection.entries.length === 0 || getAuxAiMode() !== 'cli') return selection;
  const kept = keptPromptChars(maxTokens);
  for (let count = selection.entries.length; count > 0; count--) {
    const trimmed = keepFirstNotes(selection, count);
    const { messages, systemPrompt } = render(trimmed);
    const prompt = combinePrompt(messages, systemPrompt);
    // The block carries this request's nonce, so it occurs exactly once.
    const at = prompt.indexOf(trimmed.block);
    if (at >= 0 && at + trimmed.block.length <= kept) return trimmed;
  }
  return keepFirstNotes(selection, 0);
}
