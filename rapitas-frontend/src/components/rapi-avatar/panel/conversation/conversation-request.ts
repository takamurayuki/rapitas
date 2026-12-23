/**
 * conversation-request
 *
 * What ラピ's conversation puts into the requests it makes about a sentence.
 * Pure helpers: not responsible for sending anything.
 */
import type { NoteRequest, RapiMessage } from './conversation-types';

// NOTE: the limits of `POST /assistant/note/draft`; past them it answers 422.
const NOTE_MAX_TURNS = 12;
const NOTE_MAX_TURN_CHARS = 8000;

/**
 * The task last named in the thread, newest first, for a reply card whose
 * sentence names none ("推奨で答えて"). A number of three or more digits, the
 * shape every task id here has.
 *
 * @param lines - The thread so far / これまでの会話
 * @returns The task id, or undefined / タスク番号
 */
export function recentTaskIdIn(lines: readonly RapiMessage[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const ids = [...(lines[i].text ?? '').normalize('NFKC').matchAll(/#?(\d{3,6})/g)];
    if (ids.length > 0) return Number(ids[ids.length - 1][1]);
  }
  return undefined;
}

/** A key no other line of any client will have. */
export function newClientId(): string {
  const c = globalThis.crypto;
  return c && typeof c.randomUUID === 'function'
    ? `web-${c.randomUUID()}`
    : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The newest turns a note draft can be handed.
 *
 * @param history - The turns said before the request, oldest first / 依頼前の会話
 * @returns At most 12 turns of at most 8000 characters / 上限内の会話
 */
export function clipConversation(
  history: ReadonlyArray<{ role: RapiMessage['role']; content: string }>,
): NoteRequest['conversation'] {
  return history.slice(-NOTE_MAX_TURNS).map((turn) => ({
    role: turn.role === 'user' ? 'user' : 'assistant',
    content: turn.content.slice(0, NOTE_MAX_TURN_CHARS),
  }));
}
