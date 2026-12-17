'use client';
/**
 * use-screen-mock-comments
 *
 * Holds the comments a person leaves, per mock, for one question round: add, rewrite the
 * text, delete (the rest renumber because the number is the position), and the caps the
 * backend also enforces. Not responsible for drawing or for sending.
 */
import { useCallback, useState } from 'react';
import type { CommentTarget, MockComment } from './screen-mock-frame-answer';

/** Most comments one answer may carry (the backend refuses more). */
export const MAX_COMMENTS = 20;
/** Longest comment, in characters (the backend refuses more). */
export const MAX_COMMENT_CHARS = 1000;

/** Whether a comment text may be saved. */
export function isSavableText(text: string): boolean {
  return text.trim().length > 0 && text.length <= MAX_COMMENT_CHARS;
}

export interface ScreenMockCommentsApi {
  /** Comments of one mock, in number order. */
  of: (mockId: string) => MockComment[];
  /** Comments of every mock together. */
  total: number;
  /** Save a new place comment; false when the cap or the text rule refuses it. */
  add: (mockId: string, text: string, target: CommentTarget) => boolean;
  /** Rewrite only the text of comment `index`. */
  update: (mockId: string, index: number, text: string) => boolean;
  /** Delete comment `index`; later numbers move up. */
  remove: (mockId: string, index: number) => void;
}

/**
 * Comment state for one question round.
 *
 * @returns The comment API / コメントの操作
 */
export function useScreenMockComments(): ScreenMockCommentsApi {
  const [byMock, setByMock] = useState<Record<string, MockComment[]>>({});

  const of = useCallback((id: string) => byMock[id] ?? [], [byMock]);
  const add = useCallback(
    (id: string, text: string, target: CommentTarget) => {
      if (!isSavableText(text) || (byMock[id]?.length ?? 0) >= MAX_COMMENTS) return false;
      setByMock((m) => ({ ...m, [id]: [...(m[id] ?? []), { text, target }] }));
      return true;
    },
    [byMock],
  );
  const update = useCallback(
    (id: string, index: number, text: string) => {
      if (!isSavableText(text) || !byMock[id]?.[index]) return false;
      setByMock((m) => ({
        ...m,
        [id]: (m[id] ?? []).map((c, i) => (i === index ? { ...c, text } : c)),
      }));
      return true;
    },
    [byMock],
  );
  const remove = useCallback((id: string, index: number) => {
    setByMock((m) => ({ ...m, [id]: (m[id] ?? []).filter((_, i) => i !== index) }));
  }, []);

  const total = Object.values(byMock).reduce((n, list) => n + list.length, 0);
  return { of, total, add, update, remove };
}
