'use client';
/**
 * ScreenMockCommentPopover
 *
 * The small box beside a comment rectangle: heading (what the rectangle points at), a text
 * field with its length, and Save / Delete. Drawn by the outer page on the transparent
 * layer, never inside the mock frame. Not responsible for placing itself or for storing.
 */

import { useState, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import type { CommentTarget } from './screen-mock-frame-answer';
import { MAX_COMMENT_CHARS, MAX_COMMENTS, isSavableText } from './use-screen-mock-comments';

/** Size the layer reserves for the box (measured: two-row field, no notice) when it decides above or below. */
export const POPOVER_SIZE = { w: 260, h: 150 };

type Translate = (key: string, values?: Record<string, string | number>) => string;

/**
 * The heading words for a place: the element, several elements, or part of one element.
 * Shared with the previous-comments list so both name a place the same way.
 *
 * @param target - The place / 場所
 * @param t - Translator of `workflow.screenMock` / 翻訳関数
 * @returns Plain text (rendered as text, never as HTML) / 見出しの文字
 */
export function describeTarget(target: CommentTarget, t: Translate): string {
  const els = target.elements;
  let label: string;
  if (els.length === 1) {
    const { tag, text } = els[0];
    label = text ? t('headingElement', { tag, text }) : tag;
  } else {
    const tags = [...new Set(els.map((e) => e.tag))].join(', ');
    label = t('headingMany', { n: els.length, tags });
  }
  if (target.partial) label = t('headingPartial', { label });
  return target.more > 0 ? `${label} ${t('headingMore', { n: target.more })}` : label;
}

interface PopoverProps {
  heading: string;
  /** True for a saved comment (Save rewrites its text), false for a new one. */
  saved: boolean;
  initialText: string;
  /** The answer already holds the most comments. */
  atCap: boolean;
  style: CSSProperties;
  onSave: (text: string) => void;
  onDelete: () => void;
  onEnter: () => void;
  onLeave: () => void;
}

const BTN =
  'rounded-lg border border-zinc-300 bg-white px-3 py-1 text-sm text-zinc-900 hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700';

/**
 * Comment box with a text field, Save and Delete.
 *
 * @param props - See {@link PopoverProps}.
 */
export function ScreenMockCommentPopover(props: PopoverProps) {
  const t = useTranslations('workflow.screenMock');
  const [text, setText] = useState(props.initialText);
  const blockedByCap = !props.saved && props.atCap;
  const tooLong = text.length > MAX_COMMENT_CHARS;
  const canSave = isSavableText(text) && !blockedByCap;

  return (
    // Stops the layer under it from reading a click or a move inside the box as its own.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
    <div
      data-testid="screen-mock-comment-popover"
      style={{ ...props.style, width: POPOVER_SIZE.w }}
      onClick={(e) => e.stopPropagation()}
      onMouseMove={(e) => e.stopPropagation()}
      onMouseEnter={props.onEnter}
      onMouseLeave={props.onLeave}
      className="absolute z-20 flex flex-col gap-1.5 rounded-lg border border-zinc-400 bg-white p-2 text-zinc-900 shadow-lg dark:border-zinc-500 dark:bg-zinc-900 dark:text-zinc-100"
    >
      <strong
        data-testid="screen-mock-comment-heading"
        className="truncate text-xs"
        title={props.heading}
      >
        {props.heading}
      </strong>
      <textarea
        data-testid="screen-mock-comment-text"
        aria-label={t('commentPlaceholder')}
        placeholder={t('commentPlaceholder')}
        rows={2}
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="w-full rounded-lg border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100"
      />
      {(tooLong || blockedByCap) && (
        <p role="alert" className="text-xs text-red-700 dark:text-red-300">
          {tooLong
            ? t('commentTooLong', { max: MAX_COMMENT_CHARS })
            : t('commentCap', { max: MAX_COMMENTS })}
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        <small
          data-testid="screen-mock-comment-counter"
          className={`text-xs ${tooLong ? 'text-red-700 dark:text-red-300' : 'text-zinc-600 dark:text-zinc-400'}`}
        >
          {t('commentCounter', { n: text.length, max: MAX_COMMENT_CHARS })}
        </small>
        <button
          type="button"
          data-testid="screen-mock-comment-delete"
          className={BTN}
          onClick={props.onDelete}
        >
          {t('commentDelete')}
        </button>
        <button
          type="button"
          data-testid="screen-mock-comment-save"
          disabled={!canSave}
          className={BTN}
          onClick={() => props.onSave(text)}
        >
          {t('commentSave')}
        </button>
      </div>
    </div>
  );
}
