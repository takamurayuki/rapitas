/**
 * conversation-types
 *
 * The shape of one line in ラピ's conversation. Modelled on the mobile app's
 * `RapiMessage` (rapitas-mobile/lib/models/rapi_chat/rapi_chat_message.dart):
 * what you said, what she said, the note saying where a sentence went, and
 * the card that answers it, all in one thread.
 */
import type { PromptDestination } from '../RapiPrompt';
import type { OpenTarget } from '../../intake/open/open-screen-path';
import type { NoteReference } from '@/components/note-references';

/** Who a line is from. `system` is the routing note between the two. */
export type RapiRole = 'user' | 'assistant' | 'system';

/** What a note is written from, as it stood when it was asked for. */
export interface NoteRequest {
  /** The turns before the sentence, within the draft API's limits. / 直前の会話 */
  conversation: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** The goal that was open, if any. / 依頼時に開いていたゴール */
  goalId?: number;
}

export interface RapiMessage {
  id: number;
  /**
   * The line's key in its conversation space (`RapiChatMessage.clientId`),
   * shared with the mobile app. A resend rewrites the same row.
   */
  clientId: string;
  role: RapiRole;
  text: string;
  /**
   * For a `system` line: the mode the sentence was routed to. The thread
   * draws that mode's card under the note, handed the sentence.
   */
  intent?: PromptDestination;
  /** The sentence that was routed, handed to the card. / カードに渡す文 */
  handedOver?: string;
  /** Why it was routed there, from the router. / 振り分けた理由 */
  reason?: string;
  /**
   * The task last named in the thread before this sentence, for a reply card
   * whose sentence names none ("推奨で答えて"). / 直前に出たタスク
   */
  recentTaskId?: number;
  /** For a `note` card: what it is drafted from. Never saved. / ノートの材料 */
  noteRequest?: NoteRequest;
  /** For an `open` card: the screen to show, null when not found. Never saved. / 開く画面 */
  open?: OpenTarget | null;
  /**
   * Whether the line is part of the history sent to `/copilot/chat`.
   * The greeting and failure notes are not; neither are the routed
   * sentences' cards.
   */
  inHistory: boolean;
  /** A failure note, drawn in the warning colour. / 失敗の案内 */
  failed?: boolean;
  /**
   * Shown here only, never saved: the greeting and failure notes. Mobile
   * keeps the same rule (`localOnly`). / 保存しない行
   */
  localOnly?: boolean;
  /**
   * For a line loaded from a space whose card was saved by the mobile app
   * (`answer`, `roadmap`, ...): the card's kind. The web shows its text with
   * a label; the card itself is a read-only record. / 記録のカードの種類
   */
  archivedKind?: string;
  /**
   * For a `user` line: what she read it as, once her first answer to it
   * came back (the routing result). Unset while it is on its way and after a
   * failed send. Drives the stamp and its glyph (`stampGlyphFor`). Never
   * saved; a loaded line gets it back from what follows it
   * (`restoreReadMarks`). / ラピが確認したときの意図
   */
  readAs?: string;
  /**
   * For an `assistant` reply: the notes ラピ was given for it (nav78 §2.5),
   * shown as chips while the panel is open. Never saved. / 回答時に渡したノート
   */
  references?: NoteReference[];
}
