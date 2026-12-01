/**
 * page-fetcher
 *
 * Fetches one linked page behind the URL guard, within a byte and a time limit,
 * and says how much of it could be read. Never throws.
 * Not responsible for what is shown or sent to the model.
 *
 * NOTE(security): the address is resolved once for the check and again by
 * fetch, so a name that changes between the two is not caught (the same limit
 * as /url-metadata).
 */
import { createLogger } from '../../../config/logger';
import { ValidationError } from '../../../middleware/error-handler';
import {
  assertFetchableUrl,
  fetchWithCheckedRedirects,
  resolveAddresses,
  type AddressResolver,
} from '../../../utils/url-fetch';
import { extractPageText, isFullBody } from './page-text-extractor';

const log = createLogger('page-fetcher');

/** Bytes received per page before it is given up on. */
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
/** Characters of body handed to the model per page. */
export const MAX_PAGE_CHARS = 12_000;
/** Wall clock for one page, DNS included. */
export const PAGE_TIMEOUT_MS = 10_000;

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);

/**
 * How a page came out. `blocked` was refused by the safety check (or never got
 * through it) and must not be searched for elsewhere.
 */
export type PageStatus = 'ok' | 'partial' | 'failed' | 'blocked';

/** One linked page, as far as it could be read. */
export interface PageResult {
  /** As written in the message. / 発言に書かれた URL */
  url: string;
  /** After redirects; absent when nothing was read. / 転送後の URL */
  finalUrl?: string;
  status: PageStatus;
  title: string | null;
  description: string | null;
  body: string;
  /** The body was cut at {@link MAX_PAGE_CHARS}. / 本文を途中で切った */
  truncated: boolean;
  /** Why it was not read; never carries text chosen by the page. / 読めなかった理由 */
  reason?: string;
}

/** Collaborators, injectable so tests need no network. */
export interface PageFetchDeps {
  fetchImpl?: typeof fetch;
  resolver?: AddressResolver;
  timeoutMs?: number;
}

function unread(url: string, status: 'failed' | 'blocked', reason: string): PageResult {
  return { url, status, reason, title: null, description: null, body: '', truncated: false };
}

/** The body bytes, or null once they pass the limit. */
async function readBytes(res: Response, signal: AbortSignal): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_PAGE_BYTES) return null;
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** Decode with the declared character set; null when it is not supported. */
function decode(bytes: Uint8Array, contentType: string): string | null {
  // Read byte for byte: the declaration is ASCII whatever the real encoding is.
  const head = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
  const label =
    /charset\s*=\s*["']?([\w:.-]+)/i.exec(contentType)?.[1] ??
    /<meta[^>]{0,200}?charset\s*=\s*["']?([\w:.-]+)/i.exec(head)?.[1] ??
    'utf-8';
  try {
    return new TextDecoder(
      label.toLowerCase() as ConstructorParameters<typeof TextDecoder>[0],
    ).decode(bytes);
  } catch {
    return null;
  }
}

async function readPage(
  url: string,
  res: Response,
  finalUrl: string,
  signal: AbortSignal,
): Promise<PageResult> {
  const refuse = (reason: string) => {
    void res.body?.cancel().catch(() => {});
    return unread(url, 'failed', reason);
  };
  const tooLarge = `読み取りの上限（${MAX_PAGE_BYTES / 1024 / 1024}MB）を超えています`;
  if (!res.ok) return refuse(`ページが取得できませんでした（HTTP ${res.status}）`);
  const contentType = res.headers.get('content-type') ?? '';
  if (!HTML_TYPES.has(contentType.split(';')[0].trim().toLowerCase())) {
    return refuse('HTML のページではありません');
  }
  if (Number(res.headers.get('content-length') ?? 0) > MAX_PAGE_BYTES) return refuse(tooLarge);

  const bytes = await readBytes(res, signal);
  if (bytes === null) return unread(url, 'failed', tooLarge);
  const html = decode(bytes, contentType);
  if (html === null) return unread(url, 'failed', '対応していない文字コードです');

  const { title, description, body } = extractPageText(html);
  return {
    url,
    finalUrl,
    status: isFullBody(body) ? 'ok' : 'partial',
    title,
    description: description?.slice(0, MAX_PAGE_CHARS) ?? null,
    body: body.slice(0, MAX_PAGE_CHARS),
    truncated: body.length > MAX_PAGE_CHARS,
  };
}

/**
 * Fetch and read one page.
 *
 * @param url - A link taken from the message / 発言から取り出した URL
 * @param deps - Injectable fetch, DNS and time limit / 差し替え用
 * @returns What was read, or why nothing was / 読み取り結果
 */
export async function fetchPage(url: string, deps: PageFetchDeps = {}): Promise<PageResult> {
  const controller = new AbortController();
  // Address checks in flight. A timeout while one is pending counts as blocked:
  // an address that was never cleared must not be sent to a search.
  let checking = 0;
  let cleared = false;
  const resolver: AddressResolver = async (host) => {
    checking += 1;
    const addresses = await (deps.resolver ?? resolveAddresses)(host);
    checking -= 1;
    return addresses;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<PageResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      const status = cleared && checking === 0 ? 'failed' : 'blocked';
      resolve(unread(url, status, '時間内に応答がありませんでした'));
    }, deps.timeoutMs ?? PAGE_TIMEOUT_MS);
  });

  const work = async (): Promise<PageResult> => {
    try {
      const start = await assertFetchableUrl(url, resolver);
      cleared = true;
      let finalUrl = start.toString();
      const tracked = (async (input: URL, init?: RequestInit) => {
        controller.signal.throwIfAborted();
        finalUrl = input.toString();
        return (deps.fetchImpl ?? fetch)(input, init);
      }) as typeof fetch;
      const res = await fetchWithCheckedRedirects(start, {
        signal: controller.signal,
        resolver,
        fetchImpl: tracked,
      });
      if (!res) return unread(url, 'failed', 'リダイレクトが多すぎます');
      return await readPage(url, res, finalUrl, controller.signal);
    } catch (err) {
      // Only the guard's own wording is shown; other errors stay internal.
      if (err instanceof ValidationError) return unread(url, 'blocked', err.message);
      return unread(url, cleared ? 'failed' : 'blocked', 'ページに接続できませんでした');
    }
  };

  const result = await Promise.race([work(), timedOut]);
  clearTimeout(timer);
  let host = 'unknown';
  try {
    host = new URL(url).hostname;
  } catch {
    // NOTE: an unparsable link is already reported as blocked; only the log name is missing.
  }
  log.info({ host, status: result.status }, 'page read');
  return result;
}
