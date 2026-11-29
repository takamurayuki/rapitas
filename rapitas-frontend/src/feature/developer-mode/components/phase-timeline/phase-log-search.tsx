/**
 * phase-timeline/phase-log-search
 *
 * VSCode-style search for the phase log pane: compiling the query into a
 * matcher and wrapping matches in <mark>. Split out of PhaseTabPane (file-size
 * limit). Search never filters lines — the pane only highlights and navigates.
 */
import type React from 'react';

/** Marker class for match <mark>s — the navigation effect queries these. */
export const MARK_CLASS = 'pt-search-mark';
export const ACTIVE_MARK_CLASSES = ['!bg-orange-400', '!text-zinc-900'];

/** VSCode-style independent search toggles. */
export interface SearchOpts {
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
}

/**
 * Compile the search query into a matcher regex, or null when the query is
 * empty / an invalid user regex (both mean "no active search").
 *
 * @param query - Raw query text from the header search box / 検索クエリ
 * @param opts - VSCode-style match toggles / 検索トグル
 * @returns Matcher regex or null / マッチャ正規表現（無効時 null）
 */
export function buildSearchMatcher(query: string, opts: SearchOpts): RegExp | null {
  const q = opts.useRegex ? query : query.trim();
  if (!q) return null;
  try {
    let src = opts.useRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (opts.wholeWord) {
      // Whole-token match: not embedded inside a longer word/number run.
      // Unicode classes keep it meaningful for Japanese identifiers too.
      src = `(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`;
    }
    return new RegExp(src, `gu${opts.caseSensitive ? '' : 'i'}`);
  } catch {
    return null; // NOTE: invalid user regex is treated as "no search", not an error state.
  }
}

/**
 * Wrap every match of `matcher` in a <mark> carrying MARK_CLASS.
 *
 * @param text - Line text / 行の文字
 * @param matcher - Compiled matcher, or null for no search / 検索の正規表現
 * @returns The text, or the parts with marks / 文字、または印を付けた部品
 */
export function highlightMatches(text: string, matcher: RegExp | null): React.ReactNode {
  if (!matcher) return text;
  const g = new RegExp(matcher.source, matcher.flags);
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(g)) {
    if (m.index === undefined || m[0] === '') break; // zero-length guard
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(
      <mark
        key={m.index}
        className={`${MARK_CLASS} rounded bg-yellow-600/50 px-0.5 text-yellow-200`}
      >
        {m[0]}
      </mark>,
    );
    last = m.index + m[0].length;
  }
  if (last === 0) return text;
  parts.push(text.slice(last));
  return parts;
}
