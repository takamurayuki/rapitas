/**
 * screen-mock-comments
 *
 * The comments a person leaves on a mock (#1965): the shape check that every
 * entry point shares, a lenient reader for rows already stored, and the text
 * that carries them to the model. Not responsible for storing them or for
 * deciding what an answer does with them.
 */
import { ValidationError } from '../../../middleware/error-handler';

/** Most comments one answer may carry. */
export const MAX_COMMENTS_PER_ANSWER = 20;
/** Most comments a single-mock conversation may accumulate across rounds. */
export const MAX_COMMENTS_TOTAL = 40;
/** Longest comment, in characters. */
export const MAX_COMMENT_CHARS = 1000;
/** Most elements one comment may point at. */
export const MAX_TARGET_ELEMENTS = 10;

/** One element a comment points at. */
export interface CommentElement {
  path: number[];
  tag: string;
  text: string;
  outer: string;
}

/** The place a comment points at; null on the comment means the whole mock. */
export interface CommentTarget {
  rect: { x: number; y: number; w: number; h: number };
  doc: { w: number; h: number };
  partial: boolean;
  more: number;
  elements: CommentElement[];
}

/** One comment. */
export interface MockComment {
  text: string;
  target: CommentTarget | null;
}

/** What a single-mock row adds to the metadata of a mock question. */
export interface SingleMockFields {
  variant?: 'single';
  baseRound?: number;
  sourceKey?: string;
  comments?: MockComment[];
  retry?: { baseHtml: string; comments: MockComment[] };
}

const bad = (what: string): never => {
  throw new ValidationError(`コメントの形が正しくありません: ${what}`);
};
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown, what: string): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : bad(what);
const str = (v: unknown, max: number, what: string): string =>
  typeof v === 'string' && v.length <= max ? v : bad(what);

function readElement(raw: unknown): CommentElement {
  if (!isObj(raw)) return bad('element');
  const { path, tag } = raw;
  if (
    !Array.isArray(path) ||
    path.length > 40 ||
    !path.every((n) => Number.isInteger(n) && n >= 0)
  ) {
    bad('path');
  }
  if (typeof tag !== 'string' || !/^[a-z0-9]{1,12}$/.test(tag)) bad('tag');
  return {
    path: path as number[],
    tag: tag as string,
    text: str(raw.text, 120, 'element text'),
    outer: str(raw.outer, 400, 'outer'),
  };
}

function readTarget(raw: unknown): CommentTarget {
  if (!isObj(raw) || !isObj(raw.rect) || !isObj(raw.doc)) return bad('target');
  const { rect, doc } = raw;
  const elements = raw.elements;
  if (!Array.isArray(elements) || elements.length < 1 || elements.length > MAX_TARGET_ELEMENTS) {
    bad('elements');
  }
  if (typeof raw.partial !== 'boolean') bad('partial');
  if (typeof raw.more !== 'number' || !Number.isInteger(raw.more) || raw.more < 0) bad('more');
  return {
    rect: {
      x: num(rect.x, 'rect'),
      y: num(rect.y, 'rect'),
      w: num(rect.w, 'rect'),
      h: num(rect.h, 'rect'),
    },
    doc: { w: num(doc.w, 'doc'), h: num(doc.h, 'doc') },
    partial: raw.partial as boolean,
    more: raw.more as number,
    elements: (elements as unknown[]).map(readElement),
  };
}

/**
 * Check comments and rebuild them with only the known fields.
 *
 * @param raw - The `comments` item of an answer; undefined means none / 回答の comments 項目
 * @param max - Most entries allowed / 件数の上限
 * @returns The checked comments / 検査済みのコメント
 * @throws {ValidationError} Not an array, too many, or an entry outside the shape (400) / 形の外れ
 */
export function assertMockComments(
  raw: unknown,
  max: number = MAX_COMMENTS_PER_ANSWER,
): MockComment[] {
  // NOTE: Only an absent item means no comments; null is a malformed item and is refused.
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return bad('comments');
  if (raw.length > max) throw new ValidationError(`コメントは${max}件までです。`);
  return raw.map((c): MockComment => {
    if (!isObj(c)) return bad('comment');
    const text = c.text;
    if (typeof text !== 'string' || !text.trim()) bad('text is empty');
    if ((text as string).length > MAX_COMMENT_CHARS) {
      throw new ValidationError(`コメントは${MAX_COMMENT_CHARS}文字までです。`);
    }
    // NOTE: `target` must be written out: null for the whole mock, or the place. A missing key is refused.
    const target = c.target === null ? null : readTarget(c.target);
    return { text: text as string, target };
  });
}

/** Read stored comments; whatever no longer passes the shape check is dropped as a whole. */
export function readStoredComments(raw: unknown): MockComment[] {
  try {
    return assertMockComments(raw, MAX_COMMENTS_TOTAL);
  } catch {
    return [];
  }
}

/**
 * Read the single-mock fields of a stored row defensively.
 *
 * @param raw - Decoded transition metadata / 遷移のメタデータ
 * @returns Only the fields that are present and usable; {} for a three-mock row / 使える項目だけ
 */
export function readSingleFields(
  raw: Record<string, unknown> | null | undefined,
): SingleMockFields {
  if (raw?.variant !== 'single') return {};
  const retry = raw.retry;
  return {
    variant: 'single',
    ...(typeof raw.baseRound === 'number' ? { baseRound: raw.baseRound } : {}),
    ...(typeof raw.sourceKey === 'string' ? { sourceKey: raw.sourceKey } : {}),
    comments: readStoredComments(raw.comments),
    ...(isObj(retry) && typeof retry.baseHtml === 'string'
      ? { retry: { baseHtml: retry.baseHtml, comments: readStoredComments(retry.comments) } }
      : {}),
  };
}

/** A fence longer than any backtick run in the text, so the text cannot close it. */
export function fenceText(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** The text as a fenced block, so it reads as data and never as an instruction. */
export function fenced(text: string, lang = ''): string {
  const fence = fenceText(text);
  return `${fence}${lang}\n${text}\n${fence}`;
}

const pct = (n: number, whole: number) => (whole > 0 ? Math.round((n / whole) * 1000) / 10 : 0);

/**
 * Format comments for a prompt or a role's context, in one fixed shape.
 *
 * @param comments - The comments, numbered from 1 in order / コメント（1から番号）
 * @returns The text, or '' when there is none / 本文。無ければ空
 */
export function formatCommentsForPrompt(comments: MockComment[]): string {
  return comments
    .map((c, i) => {
      const head = `### コメント ${i + 1}`;
      const t = c.target;
      if (!t)
        return `${head}\n- 対象: なし（案の全体へのコメント）\n- コメント:\n${fenced(c.text)}`;
      const place = `x=${pct(t.rect.x, t.doc.w)}% y=${pct(t.rect.y, t.doc.h)}% 幅=${pct(t.rect.w, t.doc.w)}% 高さ=${pct(t.rect.h, t.doc.h)}%`;
      const els = t.elements
        .map(
          (e) =>
            `  - 要素の種類: ${e.tag}\n    文字の先頭:\n${fenced(e.text)}\n    HTML の先頭:\n${fenced(e.outer, 'html')}`,
        )
        .join('\n');
      const more = t.more > 0 ? `\n- ほか ${t.more} 個の要素` : '';
      return `${head}\n- 対象の要素:\n${els}${more}\n- 一部かどうか: ${t.partial ? '一部（要素の一部だけを囲んでいる）' : '要素全体'}\n- 長方形の位置（モックの幅と高さに対する割合）: ${place}\n- コメント:\n${fenced(c.text)}`;
    })
    .join('\n\n');
}
