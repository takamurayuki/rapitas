/**
 * page-reply
 *
 * Writes the fixed notes above a reply and the sources under it, and keeps the
 * model's text from making a viewer load anything from outside.
 * Written by code, not the model, so what was and was not read is not its call.
 */
import { MAX_PAGES } from './url-extraction';
import type { PageResult } from './page-fetcher';

const MAX_TITLE_CHARS = 120;

const READ_HEADING = '**読んだページ**';
const SUPPLEMENT_HEADING = '**紹介記事の出典(元のページではなく紹介記事からのまとめ)**';
const MARKERS = [
  READ_HEADING,
  SUPPLEMENT_HEADING,
  '> 読めませんでした: ',
  '> 本文は読めませんでした: ',
  '> 元のページではなく紹介記事からのまとめです。',
  `> 1回に読むのは${MAX_PAGES}ページまでです。`,
];

/**
 * Remove what would be fetched on display: image marks, `<img>`, and mermaid
 * diagrams (which can embed images). Plain links stay; they need a click.
 *
 * @param content - Model-written Markdown / モデルが書いた Markdown
 * @returns The same text with those neutralised / 無害化した文字列
 */
export function sanitizeReply(content: string): string {
  return (
    content
      .replace(/!+(?=\[)/g, '')
      .replace(/<(?=im(?:g|age))/gi, '&lt;')
      // An entity or backslash in the info string can still spell "mermaid".
      .replace(/^([ \t>*+\-\d.)]*(?:`{3,}|~{3,}))(.*)$/gm, (line, fence: string, info: string) =>
        /mermaid|&|\\/i.test(info) ? `${fence}text` : line,
      )
  );
}

/**
 * Whether the conversation already carries a page-reading reply.
 *
 * @param history - Earlier turns / これまでの会話
 * @returns true when any turn has one of the fixed headings / 見出しがあれば true
 */
export function hasPageMarkers(history: Array<{ content: string }>): boolean {
  return history.some((turn) => MARKERS.some((marker) => turn.content.includes(marker)));
}

function linkUrl(url: string): string {
  return url.replace(/[()[\]`\s<>]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function cleanTitle(title: string | null): string {
  return (title ?? '')
    .replace(/[[\]<>\\`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_CHARS);
}

function sourceLine(page: PageResult): string {
  const url = page.finalUrl ?? page.url;
  const label = cleanTitle(page.title) || new URL(url).hostname;
  const cut = page.truncated ? '(冒頭の部分だけを読みました)' : '';
  return `- [${label}](${linkUrl(url)})${cut}`;
}

function pageNote(page: PageResult): string | null {
  const url = linkUrl(page.url);
  if (page.status === 'ok') return null;
  if (page.status !== 'partial') return `> 読めませんでした: ${url} — 理由: ${page.reason}`;
  const title = cleanTitle(page.title);
  const read = [
    title ? `題名「${title}」` : '',
    page.description ? '説明文' : '',
    page.body ? `本文の冒頭 ${page.body.length} 字` : '',
  ].filter(Boolean);
  return read.length > 0
    ? `> 本文は読めませんでした: ${url} — 読めたのは${read.join('、')}だけです。`
    : `> 本文は読めませんでした: ${url} — 何も読み取れませんでした。`;
}

/** Whatever the model left open would swallow the source list. */
function closeFence(text: string): string {
  let open = '';
  for (const line of text.split('\n')) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) continue;
    if (!open) open = fence[1];
    else if (fence[1].startsWith(open) && !fence[2].trim()) open = '';
  }
  return open ? `${text}\n${open}` : text;
}

/**
 * The reply the user sees and the history keeps.
 *
 * @param input - The model's text and what was read / モデルの回答と読み取り結果
 * @returns Notes, the sanitised answer, then the sources / 注記・回答・出典
 */
export function composePageReply(input: {
  content: string;
  pages: PageResult[];
  supplements: PageResult[];
  /** The link the supplements stand in for. / 紹介記事で補った URL */
  supplementedUrl?: string;
  /** The link that was searched for in vain. / 補えなかった URL */
  unsupplementedUrl?: string;
  omitted: number;
}): string {
  const { pages, supplements, omitted } = input;
  const notes: string[] = [];
  for (const page of pages) {
    const note = pageNote(page);
    if (note) notes.push(note);
    if (page.url === input.supplementedUrl) {
      notes.push(
        `> 元のページではなく紹介記事からのまとめです。元のページの本文は読めませんでした: ${linkUrl(page.url)}`,
      );
    }
    if (page.url === input.unsupplementedUrl) notes.push('> 紹介記事でも補えませんでした。');
  }
  if (omitted > 0) {
    notes.push(`> 1回に読むのは${MAX_PAGES}ページまでです。残り${omitted}件は読んでいません。`);
  }

  // A page of which no body was read is not listed as read.
  const read = pages.filter((p) => p.status === 'ok' || (p.status === 'partial' && p.body));
  const sources = [
    read.length > 0 ? `${READ_HEADING}\n\n${read.map(sourceLine).join('\n')}` : '',
    supplements.length > 0
      ? `${SUPPLEMENT_HEADING}\n\n${supplements.map(sourceLine).join('\n')}`
      : '',
  ].filter(Boolean);

  return [
    ...notes,
    closeFence(sanitizeReply(input.content)),
    ...(sources.length > 0 ? ['---', ...sources] : []),
  ].join('\n\n');
}
