/**
 * CopilotNoteMemoryConfig
 *
 * The one place holding the numbers and fixed phrases that decide which notes
 * ラピ is given (nav78 design §2.2 / §2.3): thresholds, the same-theme bonus,
 * the per-request limits, and the phrases that count as an explicit request.
 * Not responsible for applying them — see copilot-note-memory.ts.
 *
 * NOTE: Every value here is the design's initial value, to be re-measured in
 * stage 1 against a fixed evaluation set (§2.3 "段階1で実測して調整する").
 * Change them here only; nothing else may hard-code a copy.
 */

/** Limits for one request (§2.3 上限). Characters are counted in code points. */
export interface NoteMemoryLimits {
  /** Notes passed at most. / 渡すノートの最大件数 */
  maxNotes: number;
  /** Of those, at most this many come from the task's links. / うちタスク文脈から */
  maxTaskNotes: number;
  /** One excerpt at most. / 1件の抜粋の上限 */
  maxExcerptChars: number;
  /** All excerpts together at most. / 抜粋の合計の上限 */
  maxTotalChars: number;
  /** Keyword threshold τ: s(n) must be at least this. / キーワード一致の閾値 */
  threshold: number;
}

/** Normal request limits. */
export const NOTE_MEMORY_LIMITS_NORMAL: NoteMemoryLimits = Object.freeze({
  maxNotes: 3,
  maxTaskNotes: 2,
  maxExcerptChars: 1200,
  maxTotalChars: 3600,
  // "The note covers a bit over a third of the query's idf mass."
  threshold: 0.35,
});

/** Limits when the user explicitly asked to look at notes. */
export const NOTE_MEMORY_LIMITS_EXPLICIT: NoteMemoryLimits = Object.freeze({
  maxNotes: 4,
  maxTaskNotes: 2,
  maxExcerptChars: 1200,
  maxTotalChars: 4800,
  // Same as the knowledge recall floor (recall-config lexicalMinScore): an
  // explicit ask wants the wide net recall already uses.
  threshold: 0.15,
});

/** Weight of the previous user turn's score against the current one (§2.3). */
export const PREVIOUS_TURN_WEIGHT = 0.8;

/** Added to s(n) when the note sits in the task's effective theme (§2.3 b(n)). */
export const SAME_THEME_BONUS = 0.05;

/** A query with fewer distinct bigrams than this is not matched (「それは？」). */
export const MIN_QUERY_BIGRAMS = 4;

/** Once the remaining total budget falls below this, no more notes are taken. */
export const MIN_EXCERPT_CHARS = 200;

/** Candidates re-read in the one pre-injection query (§2.3 step 6). */
export const RECHECK_PREFETCH = 10;

/**
 * Of the prefetched candidates, at most this many are task-linked: the task
 * cap (2) plus two spares, so a dropped task note can be replaced by the next
 * one while a task with many linked notes still leaves room for keyword
 * candidates in the prefetch.
 */
export const RECHECK_TASK_PREFETCH = 4;

/** How long a workspace's lexical index is trusted before it is rebuilt. */
export const NOTE_INDEX_TTL_MS = 10 * 60 * 1000;

/** Longest title / placement name written into a NOTE-DATA heading. */
export const MAX_HEADING_FIELD_CHARS = 100;

/**
 * Phrases that mean "look at my notes" (§2.2 明示). Matched as plain
 * substrings — the model never decides whether a request is explicit.
 */
export const EXPLICIT_NOTE_PHRASES: readonly string[] = Object.freeze([
  'ノートを見て',
  'ノート見て',
  'ノートを確認して',
  'ノートを参照',
  'ノートを読んで',
  'ノートを調べて',
  'ノートを探して',
  'ノートに書いた',
  'ノートに書いて',
  'ノートに書いてある',
  'ノートにある',
  'ノートに残した',
  'ノートにまとめた',
  'ノートから',
  'メモを見て',
  'メモ見て',
  'メモを確認して',
  'メモを参照',
  'メモに書いた',
  'メモしたはず',
  'メモしておいた',
  'メモに残した',
]);

/**
 * Whether the message explicitly asks ラピ to look at the user's notes.
 *
 * @param message - The user's message / 利用者の発言
 * @returns true when one of the fixed phrases appears / 固定の言い方を含めば true
 */
export function isExplicitNoteRequest(message: string): boolean {
  return EXPLICIT_NOTE_PHRASES.some((phrase) => message.includes(phrase));
}
