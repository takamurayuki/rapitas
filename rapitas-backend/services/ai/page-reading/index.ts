/**
 * page-reading
 *
 * Reads the pages linked in a chat message and hands back what the model is
 * given and how its reply is finished.
 */
import { randomUUID } from 'crypto';
import { extractUrls } from './url-extraction';
import { fetchPage } from './page-fetcher';
import { buildPageContext } from './page-context';
import { composePageReply } from './page-reply';
import { findSupplementPages, type SupplementDeps } from './page-supplement';

export { extractUrls, stripUrls, replaceUrls, MAX_PAGES } from './url-extraction';
export { sanitizeReply, hasPageMarkers } from './page-reply';

/** Injectable collaborators (fetch, DNS, search, time limits). */
export type PageReadingDeps = SupplementDeps;

/** The pages of one message. */
export interface PageReading {
  /** Appended to the model's input. / モデル入力に足す内容 */
  contextBlock: string;
  /** Adds the notes and sources to the model's reply. / 注記と出典を付ける */
  finalizeReply: (content: string) => string;
}

/**
 * Read the pages a message links to.
 *
 * @param message - The user's message / ユーザーの発言
 * @param deps - Injectable collaborators / 差し替え用
 * @returns null when the message has no link / URL が無ければ null
 */
export async function preparePageReading(
  message: string,
  deps: PageReadingDeps = {},
): Promise<PageReading | null> {
  const { urls, omitted } = extractUrls(message);
  if (urls.length === 0) return null;

  // Fetched together; the order stays that of the message.
  const pages = await Promise.all(urls.map((url) => fetchPage(url, deps)));
  // Only the first unread public page is looked up elsewhere.
  const target = pages.find((p) => p.status === 'partial' || p.status === 'failed');
  const supplements = target ? await findSupplementPages(target, deps) : [];

  return {
    contextBlock: buildPageContext(pages, supplements, randomUUID()),
    finalizeReply: (content) =>
      composePageReply({
        content,
        pages,
        supplements,
        omitted,
        supplementedUrl: supplements.length > 0 ? target?.url : undefined,
        unsupplementedUrl: supplements.length === 0 ? target?.url : undefined,
      }),
  };
}
