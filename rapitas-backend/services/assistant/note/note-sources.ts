/**
 * NoteSources
 *
 * Which URLs a note may cite (only a page the server could fetch), and how the
 * note is put together from the reply's parts.
 * Not responsible for whether a page supports what the note says, and never
 * reads or edits a markdown part: a URL the model wrote there stays as written.
 */
import { fetchPage, type PageResult } from '../../ai/page-reading/page-fetcher';

/** Pages checked per note; later URLs are dropped unchecked. */
export const MAX_SOURCES = 5;

/** A page the note cites. */
export interface NoteSourceLink {
  title: string;
  url: string;
}

/** One part of a note, in the order the model wrote it. */
export type NoteBlock = { type: 'markdown'; text: string } | { type: 'mermaid'; code: string };

/** A citation as the model offered it, not yet checked. */
export interface OfferedSource {
  url: string;
  title?: string;
}

const VERIFIED_NOTE =
  'ページを取得できたことを確かめたもので、内容の裏づけまでは確かめていません。';
const UNVERIFIED_LINE = '- 確かめられなかった（取得できるページがありませんでした）';

/** One level of matched parentheses, which CommonMark reads as part of the destination. */
const RAW_SAFE_PARENS = /^[^()\\]*(?:\([^()\\]*\)[^()\\]*)*$/;

/**
 * The URL as written inside a Markdown link: the same address once rendered.
 *
 * @param url - A fetched URL / 取得した URL
 * @returns The link destination / リンク先の表記
 */
function linkDestination(url: string): string {
  // NOTE: never percent-encode here — `%28` can be a different address than `(`.
  // Plain matched pairs stay raw so the note editor round-trips them unchanged.
  if (!/[()]/.test(url) || RAW_SAFE_PARENS.test(url)) return url;
  return url.replace(/[\\()]/g, '\\$&');
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** A page title is text a stranger chose: drop what could break out of the link. */
function cleanTitle(title: string | null | undefined, url: string): string {
  const cleaned = (title ?? '')
    .replace(/[[\]<>|`\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || hostnameOf(url);
}

/**
 * Keep the URLs whose page can actually be fetched.
 *
 * @param offered - The reply's source field / 返事の出典欄
 * @param fetchImpl - Injectable page fetch / 差し替え用の取得関数
 * @returns The verified pages, without duplicates / 取得できたページ（重複なし）
 */
export async function verifySources(
  offered: readonly OfferedSource[],
  fetchImpl: (url: string) => Promise<PageResult> = fetchPage,
): Promise<NoteSourceLink[]> {
  const titles = new Map(
    offered.filter((s) => /^https?:\/\//i.test(s.url)).map((s) => [s.url, s.title]),
  );
  const checked = await Promise.all(
    [...titles.keys()].slice(0, MAX_SOURCES).map(async (requested) => {
      const page = await fetchImpl(requested).catch(() => null);
      if (!page || (page.status !== 'ok' && page.status !== 'partial')) return null;
      const url = page.finalUrl ?? page.url;
      // The page's own title wins; the offered one only fills a gap.
      return { url, title: cleanTitle(page.title || titles.get(requested), url) };
    }),
  );
  const seen = new Set<string>();
  return checked.filter((s): s is NoteSourceLink => {
    if (!s || seen.has(s.url)) return false;
    seen.add(s.url);
    return true;
  });
}

/**
 * The citation section a note ends with.
 *
 * @param sources - The verified pages / 確認できたページ
 * @returns Markdown under `## 出典` / 出典の節
 */
export function buildSourcesSection(sources: readonly NoteSourceLink[]): string {
  if (sources.length === 0) return `## 出典\n\n${UNVERIFIED_LINE}`;
  const list = sources.map((s) => `- [${s.title}](${linkDestination(s.url)})`).join('\n');
  return `## 出典\n\n${list}\n\n${VERIFIED_NOTE}`;
}

/**
 * The saved note: the citation section, then the model's parts in its order, so
 * each diagram stays next to the text that explains it.
 *
 * NOTE: markdown parts are never read or edited. A fence one of them leaves open
 * runs into the next diagram; the prompt asks the model to close its own.
 *
 * @param blocks - The reply's parts / 返事の部品
 * @param sources - The verified pages / 確認できたページ
 * @returns The note content / ノートの内容
 */
export function assembleNoteContent(
  blocks: readonly NoteBlock[],
  sources: readonly NoteSourceLink[],
): string {
  const parts = blocks.map((block) =>
    block.type === 'markdown' ? block.text : `\`\`\`mermaid\n${block.code}\n\`\`\``,
  );
  return [buildSourcesSection(sources), '---', ...parts].join('\n\n');
}
