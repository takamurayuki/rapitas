/**
 * CopilotChatSupport
 *
 * The rules sendCopilotMessage applies around one LLM call that the note
 * access (nav78 design §2.6 / §2.8) changed: which requests may use the
 * response cache and under which key, what idea extraction is fed, and how
 * the references are stored on the reply.
 * Not responsible for choosing notes (copilot-note-memory) or for the call.
 */
import { generateCacheKey } from '../local-llm/response-cache';
import { hasPageMarkers } from './page-reading';
import type { NoteReference } from './copilot-note-memory';

/** What decides whether a request may touch the response cache. */
export interface CacheEligibility {
  /** Linked pages were read for this message. */
  withPages: boolean;
  /** Notes passed to the model. */
  noteCount: number;
  /** The task context carries 「関連する既存ナレッジ」. */
  includesRelatedKnowledge: boolean;
  /** Turns of conversation history passed to the model. */
  historyLength: number;
}

/**
 * Whether the request may read and write the response cache (§2.6 rules
 * 1–5): never when notes, related knowledge, history or pages went in, since
 * the reply could then depend on them and the cache cannot restore its sources.
 *
 * @param e - What went into the request / 要求に入ったもの
 * @returns true only for a request that depends on none of them / どれにも依存しなければ true
 */
export function mayUseResponseCache(e: CacheEligibility): boolean {
  return !e.withPages && e.noteCount === 0 && !e.includesRelatedKnowledge && e.historyLength === 0;
}

/**
 * The response-cache key: the previous key's material plus the request's
 * workspace, so an answer is never shared across workspaces. The NULL
 * partition is the single value `workspace:null`. There is no fallback to the
 * old (workspace-less) key — rows written under it expire with their TTL.
 *
 * @param systemPrompt - The chosen system prompt / システムプロンプト
 * @param contextPrompt - The final user input / 最終的な利用者入力
 * @param workspaceId - The request's workspace / 要求のワークスペース
 * @returns The cache key / キャッシュキー
 */
export function copilotCacheKey(
  systemPrompt: string,
  contextPrompt: string,
  workspaceId: number | null,
): string {
  return generateCacheKey('copilot', 'auto', systemPrompt, [
    { role: 'workspace', content: `workspace:${workspaceId === null ? 'null' : workspaceId}` },
    { role: 'user', content: contextPrompt },
  ]);
}

/**
 * The history idea extraction may read: the user's own turns only (§2.8).
 * A reply may restate a note the user never asked to file, and its source
 * cannot be told from the text, so assistant turns are left out — also when
 * the setting is off, since earlier replies may still carry notes. Turns with
 * page-reading markers stay excluded as before.
 *
 * @param history - The conversation history sent by the client / 会話履歴
 * @returns The user turns without page markers / 利用者の発言（ページの印なし）
 */
export function ideaExtractionInput(
  history: Array<{ role: string; content: string }>,
): Array<{ role: string; content: string }> {
  return history.filter((turn) => turn.role === 'user' && !hasPageMarkers([turn]));
}

/**
 * The `CopilotMessage.metadata` written with a reply (§2.5); undefined keeps
 * the column default for replies that were given no notes.
 *
 * @param references - The notes passed for this reply / この返答で渡したノート
 * @returns The JSON string, or undefined / JSON 文字列（無ければ undefined）
 */
export function replyMetadata(references: NoteReference[]): string | undefined {
  return references.length > 0 ? JSON.stringify({ references }) : undefined;
}
