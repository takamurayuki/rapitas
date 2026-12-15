/**
 * preference-sources
 *
 * What the preference scan judges: the shapes of the raw inputs, the pure
 * builders that turn them into materials, and the interface the database side
 * implements. Not responsible for the model or for storing candidates.
 *
 * A material is only ever the user's own act: their words in a conversation,
 * their edit or decline of a draft, the reason they wrote in an answer. Nothing
 * ラピ said, nothing a proxy answered, nothing adopted unchanged.
 */
import type { AnswerRecord } from '../../supervision/answer-records/answer-record-types';
import { MIN_OWN_WORDS, ownWords } from './preference-answer-text';

/** Only this recent a past is read, so the first pass is not a flood. */
export const LOOKBACK_DAYS = 30;
/** Materials judged per pass, to bound the local model's time. */
export const MAX_MATERIALS_PER_PASS = 20;
/** A material that cannot be read this many times is given up. */
export const MAX_FAILURES = 3;
const MAX_CONVERSATION_CHARS = 4000;
const MAX_LINE_CHARS = 500;
const MAX_EDIT_CHARS = 1500;

/** One stored chat message. */
export interface ChatMessage {
  id: number;
  spaceId: number;
  role: string;
  text: string;
}

/** One `proposal.outcome` row with the proposal and the create request it was judged against. */
export interface OutcomeRow {
  id: number;
  proposalId: number;
  outcome: string;
  changed: string[];
  proposal: unknown;
  sent: unknown;
}

/** Everything one pass reads. */
export interface RawInputs {
  messages: ChatMessage[];
  outcomes: OutcomeRow[];
  answers: Pick<
    AnswerRecord,
    'answeredBy' | 'answerText' | 'questions' | 'answeredAt' | 'answerTransitionIds'
  >[];
}

/** What earlier passes recorded. */
export interface ScanState {
  processed: Set<string>;
  failures: Map<string, number>;
}

/** What one pass records about itself. */
export interface ScanRecord {
  processed: string[];
  failed: string[];
}

/** The database side of a pass. */
export interface PreferenceSources {
  readState(now: Date): Promise<ScanState>;
  readRaw(now: Date): Promise<RawInputs>;
  /** Returns the row id, or null when it could not be stored. */
  writeScan(record: ScanRecord): Promise<number | null>;
}

/** One thing to judge. */
export interface Material {
  kind: 'conversation' | 'edit' | 'decline' | 'answer';
  /** Marked processed together once judged. */
  keys: string[];
  prompt: string;
  /** Conversation only: the user message ids the model may cite. */
  allowedMessageIds: number[];
  /** Fixed references; empty for a conversation, whose refs come from the model's evidence. */
  refs: string[];
}

const clip = (text: string, max: number) => Array.from(text).slice(0, max).join('');
const show = (value: unknown) => clip(JSON.stringify(value) ?? '', MAX_EDIT_CHARS);

/**
 * Conversation chunks that hold a user message not yet judged.
 *
 * @param messages - Recent messages, ascending / 直近の発言（昇順）
 * @param processed - Keys already judged / 判定済みのキー
 * @returns One material per space / 空間ごとの材料
 */
export function buildConversationMaterials(
  messages: ChatMessage[],
  processed: Set<string>,
): Material[] {
  const bySpace = new Map<number, ChatMessage[]>();
  for (const m of messages) {
    if ((m.role !== 'user' && m.role !== 'assistant') || !m.text.trim()) continue;
    bySpace.set(m.spaceId, [...(bySpace.get(m.spaceId) ?? []), m]);
  }
  const out: Material[] = [];
  for (const list of bySpace.values()) {
    const fresh = (m: ChatMessage) =>
      m.role === 'user' && !processed.has(`rapi_chat_message:${m.id}`);
    if (!list.some(fresh)) continue;
    // Anchored on the oldest unjudged message, so a long conversation is worked
    // through over several passes instead of its newest part being judged forever.
    const first = list.findIndex(fresh);
    const lines: { m: ChatMessage; text: string }[] = [];
    let size = 0;
    for (const m of list.slice(Math.max(0, first - 1))) {
      const text =
        m.role === 'user'
          ? `[${m.id}] 利用者: ${clip(m.text.trim(), MAX_LINE_CHARS)}`
          : `ラピ: ${clip(m.text.trim(), MAX_LINE_CHARS)}`;
      if (lines.length > 0 && size + text.length > MAX_CONVERSATION_CHARS) break;
      size += text.length;
      lines.push({ m, text });
    }
    const users = lines.filter((l) => l.m.role === 'user').map((l) => l.m);
    const keys = users.filter(fresh).map((m) => `rapi_chat_message:${m.id}`);
    if (!keys.length) continue;
    out.push({
      kind: 'conversation',
      keys,
      prompt: lines.map((l) => l.text).join('\n'),
      allowedMessageIds: users.map((m) => m.id),
      refs: [],
    });
  }
  return out;
}

/**
 * Edits and declines of ラピ's drafts. An unedited adoption is not a material.
 *
 * @param outcomes - `proposal.outcome` rows / 採否の記録
 * @param processed - Keys already judged / 判定済みのキー
 * @returns The materials / 材料
 */
export function buildOutcomeMaterials(outcomes: OutcomeRow[], processed: Set<string>): Material[] {
  const out: Material[] = [];
  for (const row of outcomes) {
    const ref = `assistant_action:${row.id}`;
    // NOTE: the outcome is part of the mark. A decline can later be rewritten as
    // an adoption of the same row, which is a new act to judge.
    const key = `${ref}#${row.outcome}`;
    const edited = row.outcome === 'adopted_edited';
    if ((!edited && row.outcome !== 'declined') || processed.has(key)) continue;
    const prompt = edited
      ? `ラピの提案:\n${show(row.proposal)}\n利用者が実際に送った内容:\n${show(row.sent)}\n変えた所: ${row.changed.join(', ')}`
      : `ラピの提案:\n${show(row.proposal)}\n利用者はこの提案を採用せず断った。`;
    out.push({
      kind: edited ? 'edit' : 'decline',
      keys: [key],
      prompt,
      allowedMessageIds: [],
      refs: [ref, `assistant_action:${row.proposalId}`],
    });
  }
  return out;
}

/**
 * Answers in which the user wrote their own reason.
 *
 * @param answers - Answer records / 回答記録
 * @param processed - Keys already judged / 判定済みのキー
 * @param since - Oldest answer time read / 読む最古の時刻
 * @returns The materials / 材料
 */
export function buildAnswerMaterials(
  answers: RawInputs['answers'],
  processed: Set<string>,
  since: Date,
): Material[] {
  const out: Material[] = [];
  for (const record of answers) {
    const id = record.answerTransitionIds[0];
    const words = ownWords(record);
    const key = `workflow_transition:${id}`;
    if (id === undefined || processed.has(key) || new Date(record.answeredAt) < since) continue;
    if (Array.from(words).length < MIN_OWN_WORDS) continue;
    const asked = (record.questions ?? []).map((q) => q.summary).join(' / ');
    out.push({
      kind: 'answer',
      keys: [key],
      prompt: `質問: ${clip(asked, 400)}\n利用者が自分で書いた理由:\n${clip(words, 1000)}`,
      allowedMessageIds: [],
      refs: [key],
    });
  }
  return out;
}

/**
 * Everything still to judge this pass, capped.
 *
 * @param raw - The raw inputs / 生の入力
 * @param state - What earlier passes recorded / 前回までの記録
 * @param now - Pass time / 実行時刻
 * @returns At most {@link MAX_MATERIALS_PER_PASS} materials / 材料（上限あり）
 */
export function buildMaterials(raw: RawInputs, state: ScanState, now: Date): Material[] {
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000);
  const lists = [
    buildConversationMaterials(raw.messages, state.processed),
    buildOutcomeMaterials(raw.outcomes, state.processed),
    buildAnswerMaterials(raw.answers, state.processed, since),
  ];
  // Round-robin, so a long conversation cannot take every slot of the pass.
  const out: Material[] = [];
  for (let i = 0; out.length < MAX_MATERIALS_PER_PASS && lists.some((l) => i < l.length); i++) {
    for (const list of lists) {
      if (i < list.length && out.length < MAX_MATERIALS_PER_PASS) out.push(list[i]);
    }
  }
  return out;
}
