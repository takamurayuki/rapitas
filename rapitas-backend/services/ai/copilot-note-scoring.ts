/**
 * CopilotNoteScoring
 *
 * The pure parts of ラピ's note matching (nav78 design §2.3 一致度の式):
 * the queries q0 / q1, s(n) and the same-theme bonus b(n), which is decided by
 * the placement describePlacement resolves — never by comparing the raw
 * `themeId` column. Shared by the selection (copilot-note-memory.ts) and the
 * pre-injection re-check (copilot-note-recheck.ts).
 * Not responsible for reading notes or the index.
 */
import { prepareLexicalQuery, scoreDocument, toBigramCodes } from '../memory/recall/lexical-index';
import type { NoteLexicalIndex } from '../notes/memory/note-lexical-index';
import { describePlacement, type PlacementLookup } from '../notes/placement/describe-placement';
import type { PlacementColumns } from '../notes/placement/placement-types';
import {
  MIN_QUERY_BIGRAMS,
  PREVIOUS_TURN_WEIGHT,
  SAME_THEME_BONUS,
} from './copilot-note-memory-config';

/** One query the notes are matched against. */
export interface NoteQuery {
  codes: Int32Array;
  weight: number;
}

/**
 * q0 (this message) and q1 (the previous user turn), each only when it has
 * enough distinct bigrams to mean something.
 *
 * @param message - This message / 今回の発言
 * @param history - The conversation so far / 会話履歴
 * @returns The usable queries / 照合に使う照合文
 */
export function buildNoteQueries(
  message: string,
  history: Array<{ role: string; content: string }>,
): NoteQuery[] {
  const previous = [...history].reverse().find((turn) => turn.role === 'user');
  const texts: Array<[string, number]> = [[message, 1]];
  if (previous) texts.push([previous.content, PREVIOUS_TURN_WEIGHT]);
  return texts
    .map(([text, weight]) => ({ codes: toBigramCodes(prepareLexicalQuery(text)), weight }))
    .filter((q) => q.codes.length >= MIN_QUERY_BIGRAMS);
}

/**
 * s(n) for one document: the best weighted query score plus the theme bonus.
 * The bonus never makes a candidate on its own: with no lexical match the
 * score is 0.
 *
 * @param queries - q0 / q1 / 照合文
 * @param docCodes - The note's bigram codes / ノートの符号列
 * @param index - The workspace index (idf table) / 索引
 * @param bonus - b(n) / 同じテーマの加点
 * @returns The score and the codes of the query that decided it / 一致度と決めた照合文
 */
export function scoreNote(
  queries: NoteQuery[],
  docCodes: Int32Array,
  index: Pick<NoteLexicalIndex, 'idf' | 'unseenIdf'>,
  bonus: number,
): { score: number; queryCodes: Int32Array | null } {
  let best = 0;
  let queryCodes: Int32Array | null = null;
  for (const q of queries) {
    const s = q.weight * scoreDocument(q.codes, docCodes, index.idf, index.unseenIdf);
    if (s > best) {
      best = s;
      queryCodes = q.codes;
    }
  }
  return best > 0 ? { score: best + bonus, queryCodes } : { score: 0, queryCodes: null };
}

/**
 * b(n): the bonus when the theme describePlacement resolves for the note is
 * the task's effective theme. The lookup decides whether the note's theme
 * column names an in-scope theme at all, exactly as every other read does.
 *
 * @param note - The note's placement columns / ノートの置き場所の列
 * @param taskThemeId - The task's effective theme; null = no bonus / タスクの有効テーマ
 * @param lookup - In-scope rows, holding at least the task's theme / 参照表
 * @returns SAME_THEME_BONUS or 0 / 加点
 */
export function themeBonus(
  note: Partial<PlacementColumns>,
  taskThemeId: number | null,
  lookup: PlacementLookup,
): number {
  if (taskThemeId === null) return 0;
  const placement = describePlacement(note, lookup);
  return placement.kind === 'theme' && placement.themeId === taskThemeId ? SAME_THEME_BONUS : 0;
}
