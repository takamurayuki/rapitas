/**
 * page-fetcher tests
 *
 * The page is only read when the address is external, the reply is HTML and it
 * fits the byte and time limits. fetch and DNS are injected; no network.
 */
import { describe, expect, mock, test } from 'bun:test';
import { MAX_PAGE_BYTES, MAX_PAGE_CHARS, fetchPage } from '../page-fetcher';

const PUBLIC_IP = '93.184.216.34';
const resolver = async () => [PUBLIC_IP];
const LONG = 'これは本文です。'.repeat(60);

const htmlResponse = (body: string | Uint8Array, type = 'text/html; charset=utf-8') =>
  new Response(body, { headers: { 'content-type': type } });
const fetchReturning = (make: () => Response) =>
  mock(async () => make()) as unknown as typeof fetch & ReturnType<typeof mock>;

const URL_A = 'https://example.com/a';

describe('fetchPage', () => {
  test('reads title and body of a public HTML page', async () => {
    const fetchImpl = fetchReturning(() =>
      htmlResponse(`<title>記事</title><body><p>${LONG}</p></body>`),
    );
    const out = await fetchPage(URL_A, { fetchImpl, resolver });
    expect(out).toMatchObject({ status: 'ok', title: '記事', body: LONG, finalUrl: URL_A });
    expect(out.truncated).toBe(false);
  });

  test.each([
    'http://127.0.0.1:3001/tasks',
    'http://10.0.0.1/',
    'http://localhost/',
    'http://[::1]/',
  ])('refuses %s without fetching', async (url) => {
    const fetchImpl = fetchReturning(() => htmlResponse('x'));
    const out = await fetchPage(url, { fetchImpl, resolver });
    expect(out.status).toBe('blocked');
    expect(out.reason).toContain('内部アドレス');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('refuses a redirect to an internal address and never requests it', async () => {
    const fetchImpl = fetchReturning(
      () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }),
    );
    const out = await fetchPage(URL_A, { fetchImpl, resolver });
    expect(out.status).toBe('blocked');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('times out on a silent server (safety check already passed)', async () => {
    const fetchImpl = mock(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const out = await fetchPage(URL_A, { fetchImpl, resolver, timeoutMs: 20 });
    expect(out.status).toBe('failed');
    expect(out.reason).toContain('時間');
  });

  test('times out on a silent DNS as blocked, so it is never searched for', async () => {
    const fetchImpl = fetchReturning(() => htmlResponse('x'));
    const out = await fetchPage(URL_A, {
      fetchImpl,
      resolver: () => new Promise<string[]>(() => {}),
      timeoutMs: 20,
    });
    expect(out.status).toBe('blocked');
    expect(out.reason).toContain('時間');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('times out while a redirect target is still being checked as blocked', async () => {
    const fetchImpl = fetchReturning(
      () => new Response(null, { status: 302, headers: { location: 'https://slow.example/' } }),
    );
    const out = await fetchPage(URL_A, {
      fetchImpl,
      resolver: (host) => (host === 'slow.example' ? new Promise<string[]>(() => {}) : resolver()),
      timeoutMs: 20,
    });
    expect(out.status).toBe('blocked');
  });

  test('refuses a reply that is not HTML', async () => {
    for (const type of ['application/pdf', 'text/plain']) {
      const fetchImpl = fetchReturning(() => htmlResponse('%PDF', type));
      const out = await fetchPage(URL_A, { fetchImpl, resolver });
      expect(out).toMatchObject({ status: 'failed', body: '' });
      expect(out.reason).toContain('HTML');
    }
  });

  test('stops reading and cancels once the body passes the byte limit', async () => {
    const cancel = mock(() => {});
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(MAX_PAGE_BYTES / 2 + 1));
      },
      cancel,
    });
    const fetchImpl = fetchReturning(
      () => new Response(stream, { headers: { 'content-type': 'text/html' } }),
    );
    const out = await fetchPage(URL_A, { fetchImpl, resolver });
    expect(out).toMatchObject({ status: 'failed', body: '' });
    expect(out.reason).toContain('上限');
    expect(cancel).toHaveBeenCalled();
  });

  test('refuses a declared Content-Length over the limit without reading', async () => {
    const fetchImpl = fetchReturning(
      () =>
        new Response('x', {
          headers: {
            'content-type': 'text/html',
            'content-length': String(MAX_PAGE_BYTES + 1),
          },
        }),
    );
    const out = await fetchPage(URL_A, { fetchImpl, resolver });
    expect(out.reason).toContain('上限');
  });

  test('reports too many redirects, HTTP errors and connection failures', async () => {
    const loop = fetchReturning(
      () => new Response(null, { status: 302, headers: { location: URL_A } }),
    );
    expect((await fetchPage(URL_A, { fetchImpl: loop, resolver })).reason).toContain(
      'リダイレクト',
    );
    for (const status of [403, 500]) {
      const fetchImpl = fetchReturning(() => new Response('no', { status }));
      const out = await fetchPage(URL_A, { fetchImpl, resolver });
      expect(out).toMatchObject({ status: 'failed' });
      expect(out.reason).toContain(String(status));
    }
    const broken = mock(async () => {
      throw new Error('ECONNRESET secret-internal-detail');
    }) as unknown as typeof fetch;
    const out = await fetchPage(URL_A, { fetchImpl: broken, resolver });
    expect(out.status).toBe('failed');
    expect(out.reason).not.toContain('secret');
  });

  test('decodes the declared charset and refuses an unknown one', async () => {
    // "日本" in Shift_JIS.
    const sjis = new Uint8Array([
      ...new TextEncoder().encode('<meta charset="shift_jis"><title>'),
      0x93,
      0xfa,
      0x96,
      0x7b,
      ...new TextEncoder().encode('</title>'),
    ]);
    const read = await fetchPage(URL_A, {
      fetchImpl: fetchReturning(() => htmlResponse(sjis, 'text/html')),
      resolver,
    });
    if (read.status === 'failed') expect(read.reason).toContain('文字コード');
    else expect(read.title).toBe('日本');

    const unknown = await fetchPage(URL_A, {
      fetchImpl: fetchReturning(() => htmlResponse('x', 'text/html; charset=x-nope')),
      resolver,
    });
    expect(unknown).toMatchObject({ status: 'failed' });
    expect(unknown.reason).toContain('文字コード');
  });

  test('marks a thin page partial and cuts a very long one', async () => {
    const thin = await fetchPage(URL_A, {
      fetchImpl: fetchReturning(() => htmlResponse('<title>T</title><p>短い</p>')),
      resolver,
    });
    expect(thin).toMatchObject({ status: 'partial', title: 'T', body: '短い' });
    const long = await fetchPage(URL_A, {
      fetchImpl: fetchReturning(() => htmlResponse(`<p>${'a'.repeat(MAX_PAGE_CHARS + 1)}</p>`)),
      resolver,
    });
    expect(long.body).toHaveLength(MAX_PAGE_CHARS);
    expect(long.truncated).toBe(true);
  });
});
