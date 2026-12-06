/**
 * OrganizeSimilarity
 *
 * The lexical similarity the folder organizer classifies by (nav78 §3.3
 * 特徴と一致度, Q4 = (a): vocabulary only, no model): note features, the IDF
 * table of one workspace, the note-to-note similarity `sim(a, b)` and the
 * note-to-folder fit `fit(n, F)`. Pure — no I/O.
 *
 * The bigram encoding, the query truncation and the coverage score are the
 * knowledge recall's (memory/recall/lexical-index), as for ラピ's note index;
 * neither index is shared.
 *
 * Not responsible for deciding moves — see organize-classify.
 */
import {
  prepareLexicalQuery,
  scoreDocument,
  toBigramCodes,
} from '../../../memory/recall/lexical-index';
import {
  FOLDER_FIT_DOCTYPE_BONUS,
  FOLDER_FIT_TAG_BONUS,
  FOLDER_FIT_TOP_K,
} from '../organize-config';

/** A note as the classifier sees it. */
export interface OrganizeFeatures {
  id: string;
  /** The query side: title whole + the first 600 characters of the body. */
  query: Int32Array;
  /** The document side: title and body whole. */
  doc: Int32Array;
  tags: string[];
  docType: string | null;
}

/** One workspace's IDF table. */
export interface SimilarityModel {
  idf: Map<number, number>;
  unseenIdf: number;
}

/** Note text fields the features are built from. */
export interface FeatureSource {
  id: string;
  title: string;
  content: string;
  tags?: string | null;
  docType?: string | null;
}

function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Build a note's features (§3.3: query = prepareLexicalQuery(title + "\n" +
 * body), document = title and body whole).
 *
 * @param note - The note's text fields / ノートの本文等
 * @returns The features / 特徴
 */
export function noteFeatures(note: FeatureSource): OrganizeFeatures {
  const text = `${note.title}\n${note.content}`;
  return {
    id: note.id,
    query: toBigramCodes(prepareLexicalQuery(text)),
    doc: toBigramCodes(text),
    tags: parseTags(note.tags),
    docType: note.docType ?? null,
  };
}

// NOTE: the same BM25-style smoothed idf as the knowledge recall and ラピ's
// note index (§2.3 IDF 表の作り方). Copied rather than exported from
// note-lexical-index, whose module is mocked whole by its tests.
function idfOf(docCount: number, df: number): number {
  return Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
}

/**
 * The IDF table of one workspace, from every note in it.
 *
 * @param all - Features of every note of the workspace / ワークスペースの全ノートの特徴
 * @returns The table / IDF 表
 */
export function buildSimilarityModel(all: OrganizeFeatures[]): SimilarityModel {
  const df = new Map<number, number>();
  for (const f of all) for (const g of f.doc) df.set(g, (df.get(g) ?? 0) + 1);
  const idf = new Map<number, number>();
  for (const [g, n] of df) idf.set(g, idfOf(all.length, n));
  return { idf, unseenIdf: idfOf(all.length, 0) };
}

/**
 * sim(a, b): the smaller of the two directions, so a long note that merely
 * covers a short one does not count as the same line (§3.3).
 *
 * @param a - One note / ノート a
 * @param b - The other / ノート b
 * @param model - The workspace's IDF table / IDF 表
 * @returns 0..1 / 一致度
 */
export function noteSimilarity(
  a: OrganizeFeatures,
  b: OrganizeFeatures,
  model: SimilarityModel,
): number {
  const ab = scoreDocument(a.query, b.doc, model.idf, model.unseenIdf);
  if (ab === 0) return 0;
  return Math.min(ab, scoreDocument(b.query, a.doc, model.idf, model.unseenIdf));
}

/** sim with a symmetric memo, since grouping and fits ask for the same pairs. */
export class SimilarityCache {
  private readonly memo = new Map<string, number>();
  constructor(readonly model: SimilarityModel) {}

  /**
   * sim(a, b), memoised.
   *
   * @param a - One note / ノート a
   * @param b - The other / ノート b
   * @returns 0..1 / 一致度
   */
  sim(a: OrganizeFeatures, b: OrganizeFeatures): number {
    const key = a.id < b.id ? `${a.id}\u0000${b.id}` : `${b.id}\u0000${a.id}`;
    let value = this.memo.get(key);
    if (value === undefined) {
      value = noteSimilarity(a, b, this.model);
      this.memo.set(key, value);
    }
    return value;
  }
}

/**
 * Whether one of the note's tags is carried by at least half the folder's notes.
 *
 * NOTE: counted per tag (review stage2-A should-fix): "shares a tag with half
 * the folder" means the same tag. Counting notes that share *any* tag let
 * one note tagged 旅行 and another tagged 家計 add up to half, which is not
 * a common line.
 */
function tagHeldByHalf(tags: string[], members: OrganizeFeatures[]): boolean {
  for (const tag of new Set(tags)) {
    const holders = members.filter((m) => m.tags.includes(tag)).length;
    if (holders > 0 && holders * 2 >= members.length) return true;
  }
  return false;
}

/** The single most common non-null docType, or null on a tie or none. */
function dominantDocType(members: OrganizeFeatures[]): string | null {
  const counts = new Map<string, number>();
  for (const m of members) if (m.docType) counts.set(m.docType, (counts.get(m.docType) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  let tie = false;
  for (const [type, count] of counts) {
    if (count > bestCount) {
      best = type;
      bestCount = count;
      tie = false;
    } else if (count === bestCount) tie = true;
  }
  return tie ? null : best;
}

/**
 * fit(n, F): the mean of the top-3 similarities between the note and the
 * folder's notes (fewer when the folder has fewer), plus the tag and docType
 * bonuses. `members` must already exclude `note` itself. A folder with no
 * other note has no fit (null), so it is never a destination (§3.3).
 *
 * @param note - The note being placed / 判定するノート
 * @param members - The folder's notes at the start of the run, without `note` / フォルダの中のノート
 * @param cache - The similarity memo / 一致度のメモ
 * @returns The fit, or null for an empty folder / 一致度（空のフォルダは null）
 */
export function folderFit(
  note: OrganizeFeatures,
  members: OrganizeFeatures[],
  cache: SimilarityCache,
): number | null {
  if (members.length === 0) return null;
  const sims = members.map((m) => cache.sim(note, m)).sort((x, y) => y - x);
  const top = sims.slice(0, FOLDER_FIT_TOP_K);
  let fit = top.reduce((s, v) => s + v, 0) / top.length;
  if (tagHeldByHalf(note.tags, members)) fit += FOLDER_FIT_TAG_BONUS;
  const dominant = dominantDocType(members);
  if (dominant !== null && note.docType === dominant) fit += FOLDER_FIT_DOCTYPE_BONUS;
  return fit;
}
