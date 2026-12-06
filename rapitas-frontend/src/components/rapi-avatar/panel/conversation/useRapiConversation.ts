/**
 * useRapiConversation
 *
 * What happens when you write to ラピ: the sentence joins the thread at
 * once, she works out where it goes, and the answer follows it — a routing
 * note and that mode's card, or, when it is not a request for any of her
 * modes, a reply in words from `/copilot/chat`.
 *
 * Mirrors the mobile app's send flow (rapitas-mobile/lib/providers/
 * rapi_chat/rapi_chat_send.part.dart), so the two clients answer the same
 * sentence the same way. Not responsible for drawing — see `RapiThread`.
 */
import { useCallback, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';
import { RULE_DESTINATIONS, type PromptDestination } from '../RapiPrompt';
import type { RapiMessage } from './conversation-types';
import { READ_AS_CHAT } from '@/components/ui/chat';
import { parseNoteReferences } from '@/components/note-references';

const logger = createLogger('rapi-conversation');

/**
 * How many lines the thread keeps.
 *
 * A conversation in a panel, not an archive: past this the oldest go, which
 * also bounds how many cards stay mounted.
 */
export const MAX_MESSAGES = 100;

interface Options {
  /** True when `consult` is a destination that exists right now. */
  hasOpenTask: boolean;
  /** Her opening line, the first message in the thread. / 最初の挨拶 */
  greeting: string;
  /** Said when a sentence could not be sent. / 送信失敗の案内 */
  failedText: string;
  /**
   * Called with lines that were added or changed and should be saved to the
   * conversation space. Lines marked `localOnly` are never passed. / 保存する行
   */
  onSave?: (lines: RapiMessage[]) => void;
}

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
function newClientId(): string {
  const c = globalThis.crypto;
  return c && typeof c.randomUUID === 'function'
    ? `web-${c.randomUUID()}`
    : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface RapiConversation {
  messages: RapiMessage[];
  /** What is in the box. / 入力欄の文 */
  text: string;
  setText: (text: string) => void;
  sending: boolean;
  send: () => Promise<void>;
  cancel: () => void;
  /** Send a sentence to the roadmap instead of where it went. / 計画として考え直す */
  rethinkAsPlan: (sentence: string) => void;
  /**
   * Show another conversation: what is on its way is called off and the
   * thread becomes the greeting followed by `lines`. / 会話を入れ替える
   */
  replace: (lines: Omit<RapiMessage, 'id'>[]) => void;
  /**
   * Put a conversation's earlier lines in front of whatever has been said
   * since the panel opened, without calling anything off — for the history
   * that arrives after the user may already have started. / 過去の行を前に足す
   */
  prepend: (lines: Omit<RapiMessage, 'id'>[]) => void;
}

type RouteAnswer = { routed?: boolean; intent?: PromptDestination; reason?: string };
type ChatAnswer = { success?: boolean; content?: string; error?: string; references?: unknown };

/**
 * @param options - Whether a task is open, and the two lines she says herself
 * @returns The thread, the box and the actions / 会話・入力欄・操作
 */
export function useRapiConversation({
  hasOpenTask,
  greeting,
  failedText,
  onSave,
}: Options): RapiConversation {
  const nextId = useRef(1);
  // The greeting is a line she says, not a caption above the thread
  // (asked 2026-11-14). Not history, and not saved: the model did not say it.
  const greetingLine = useCallback(
    (): RapiMessage => ({
      id: 0,
      clientId: 'greeting',
      role: 'assistant',
      text: greeting,
      inHistory: false,
      localOnly: true,
    }),
    [greeting],
  );
  const [messages, setMessages] = useState<RapiMessage[]>(() => [greetingLine()]);
  const save = useRef(onSave);
  save.current = onSave;
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  /** The sentence on its way, so a cancel can hand it back by itself. */
  const pending = useRef<{ userId: number; said: string } | null>(null);
  const latest = useRef(messages);
  latest.current = messages;

  const add = useCallback((line: Omit<RapiMessage, 'id' | 'clientId'>): number => {
    const id = nextId.current++;
    const full: RapiMessage = { ...line, id, clientId: newClientId() };
    setMessages((prev) => [...prev, full].slice(-MAX_MESSAGES));
    if (!full.localOnly) save.current?.([full]);
    return id;
  }, []);

  /**
   * Take a sent sentence back out of the history and give it back to the box.
   *
   * It stays in the thread — it was said — but no longer counts as a turn,
   * and the saved row is rewritten to say so, as mobile does.
   */
  const unsend = useCallback((userId: number, said: string) => {
    const line = latest.current.find((m) => m.id === userId);
    // Not read either: a send that failed after routing loses its stamp.
    setMessages((prev) =>
      prev.map((m) => (m.id === userId ? { ...m, inHistory: false, readAs: undefined } : m)),
    );
    if (line) save.current?.([{ ...line, inHistory: false, readAs: undefined }]);
    // Only if nothing new was started meanwhile.
    setText((current) => (current.trim() ? current : said));
  }, []);

  const send = useCallback(async () => {
    const said = text.trim();
    if (!said || sending) return;
    // The history is what was said before this sentence, in order.
    const history = latest.current
      .filter((m) => m.inHistory && (m.role === 'user' || m.role === 'assistant'))
      .map((m) => ({ role: m.role, content: m.text }));
    const recentTaskId = recentTaskIdIn(latest.current);
    const userId = add({ role: 'user', text: said, inHistory: true });
    // It is in the thread now, so the box empties at once, as in a chat.
    setText('');
    const controller = new AbortController();
    inFlight.current = controller;
    pending.current = { userId, said };
    setSending(true);
    try {
      const routeRes = await fetch(`${API_BASE_URL}/assistant/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The rule-only cards this client can draw (task 1604); mobile does
        // not send this and keeps its eight destinations.
        body: JSON.stringify({ text: said, hasOpenTask, acceptsIntents: RULE_DESTINATIONS }),
        signal: controller.signal,
      });
      if (!routeRes.ok) throw new Error(`HTTP ${routeRes.status}`);
      const routed = (await routeRes.json()) as RouteAnswer;
      // Her first answer to the sentence: she has read it, as this intent.
      // The stamp goes on now, not when the sentence was sent (nav63).
      const readAs = routed.routed && routed.intent ? routed.intent : READ_AS_CHAT;
      setMessages((prev) => prev.map((m) => (m.id === userId ? { ...m, readAs } : m)));
      if (routed.routed && routed.intent) {
        add({
          role: 'system',
          // NOTE: holds the card, not words: the "took it as" sentence is no
          // longer shown or saved (#1543). Local only, so the phone does not
          // draw it as a note of its own either.
          text: '',
          intent: routed.intent,
          reason: routed.reason ?? '',
          handedOver: said,
          ...(recentTaskId !== undefined ? { recentTaskId } : {}),
          inHistory: false,
          localOnly: true,
        });
        return;
      }
      // Not a request for any of her modes: talk. This is what the mobile app
      // does with an unrouted sentence, and it replaces "I could not tell".
      const chatRes = await fetch(`${API_BASE_URL}/copilot/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: said, taskId: null, conversationHistory: history }),
        signal: controller.signal,
      });
      const reply = (await chatRes.json()) as ChatAnswer;
      if (!chatRes.ok || reply.success !== true || !reply.content) {
        throw new Error(reply.error ?? `HTTP ${chatRes.status}`);
      }
      // The notes she was given show under the reply while the panel is open;
      // they are not saved with the line, so a reopened space has none (nav78 §2.5).
      const references = parseNoteReferences(reply.references);
      add({
        role: 'assistant',
        text: reply.content,
        inHistory: true,
        ...(references.length > 0 ? { references } : {}),
      });
    } catch (err) {
      // Called off by the user: `cancel` has already given the sentence
      // back, and nothing is said about failing.
      if (controller.signal.aborted) return;
      logger.warn({ err }, 'could not answer');
      unsend(userId, said);
      add({ role: 'system', text: failedText, failed: true, inHistory: false, localOnly: true });
    } finally {
      // A cancelled request has already unlocked the box; a late `finally`
      // must not stamp on a newer send.
      if (inFlight.current === controller) {
        inFlight.current = null;
        pending.current = null;
        setSending(false);
      }
    }
  }, [add, failedText, hasOpenTask, sending, text, unsend]);

  // Hands the sentence back here rather than in the request's `catch`: a
  // request that ignores the abort would otherwise keep the box locked and
  // the sentence away until it finally answered.
  const cancel = useCallback(() => {
    inFlight.current?.abort();
    inFlight.current = null;
    if (pending.current) unsend(pending.current.userId, pending.current.said);
    pending.current = null;
    setSending(false);
  }, [unsend]);

  const rethinkAsPlan = useCallback(
    (sentence: string) => {
      add({
        role: 'system',
        text: '',
        intent: 'roadmap',
        reason: '',
        handedOver: sentence,
        inHistory: false,
        localOnly: true,
      });
    },
    [add],
  );

  const replace = useCallback(
    (lines: Omit<RapiMessage, 'id'>[]) => {
      // Anything still on its way belongs to the conversation being left;
      // letting it land would put its answer in the wrong thread.
      cancel();
      setMessages([
        greetingLine(),
        ...lines.slice(-MAX_MESSAGES).map((l) => ({ ...l, id: nextId.current++ })),
      ]);
    },
    [cancel, greetingLine],
  );

  const prepend = useCallback(
    (lines: Omit<RapiMessage, 'id'>[]) => {
      setMessages((prev) =>
        [
          greetingLine(),
          ...lines.map((l) => ({ ...l, id: nextId.current++ })),
          ...prev.filter((m) => m.clientId !== 'greeting'),
        ].slice(-MAX_MESSAGES),
      );
    },
    [greetingLine],
  );

  return { messages, text, setText, sending, send, cancel, rethinkAsPlan, replace, prepend };
}
