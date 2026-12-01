/**
 * url-extraction
 *
 * Finds the http(s) links written in a chat sentence, and takes them out of a
 * sentence so its words can be judged on their own.
 * Not responsible for deciding whether a link may be fetched (url-fetch-guard).
 * Kept free of imports so the intent rules can use it.
 */

/** How many pages one message may have read. */
export const MAX_PAGES = 3;

// Printable ASCII without space, quotes, angle brackets or backtick. ASCII only
// because Japanese follows a link with no space ("…/1を翻訳して").
const URL_PATTERN = /https?:\/\/[\x21\x23-\x26\x28-\x3b\x3d\x3f-\x5f\x61-\x7e]+/gi;

const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** Drop sentence punctuation and closing brackets that the link did not open. */
function trimTail(raw: string): string {
  const count = (ch: string) => raw.split(ch).length - 1;
  const unmatched: Record<string, number> = {};
  for (const [close, open] of Object.entries(CLOSERS))
    unmatched[close] = count(close) - count(open);

  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if ('.,;:!?'.includes(ch)) end -= 1;
    else if (unmatched[ch] > 0) {
      unmatched[ch] -= 1;
      end -= 1;
    } else break;
  }
  return raw.slice(0, end);
}

/** Whether what is left after trimming still names a host. */
function hasHost(url: string): boolean {
  return /^https?:\/\/[^/?#]/i.test(url);
}

/**
 * Replace every link in a sentence, keeping the punctuation that followed it.
 *
 * @param text - The sentence / 対象の文
 * @param replacement - What stands in for each link / 置き換える文字列
 * @returns The sentence without the links / URL を置き換えた文
 */
export function replaceUrls(text: string, replacement: string): string {
  return text.replace(URL_PATTERN, (raw) => {
    const url = trimTail(raw);
    return hasHost(url) ? replacement + raw.slice(url.length) : raw;
  });
}

/**
 * Blank out every link, so words and numbers inside it are not judged.
 *
 * @param text - The sentence / 対象の文
 * @returns The sentence with each link replaced by a space / URL を空白にした文
 */
export function stripUrls(text: string): string {
  return replaceUrls(text, ' ');
}

/**
 * The links to read, in the order written and without repeats.
 *
 * @param text - The sentence / 対象の文
 * @param max - How many to keep / 残す件数の上限
 * @returns The kept links and how many were left out / 対象の URL と上限超過の件数
 */
export function extractUrls(text: string, max = MAX_PAGES): { urls: string[]; omitted: number } {
  const all = [...new Set((text.match(URL_PATTERN) ?? []).map(trimTail).filter(hasHost))];
  return { urls: all.slice(0, max), omitted: Math.max(0, all.length - max) };
}
