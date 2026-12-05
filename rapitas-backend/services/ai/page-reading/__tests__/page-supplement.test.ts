/**
 * page-supplement tests
 *
 * Looking for another page that describes the same thing: only for public
 * pages, only with a scrubbed URL, and only pages that were really read.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { PageResult } from '../page-fetcher';

const cli = mock(async (..._args: unknown[]) => ({
  content: '{"urls":["https://one.example/x"]}',
}));
mock.module('../../../../utils/ai-client/claude-cli-provider', () => ({ callClaudeCli: cli }));
const { findSupplementPages, scrubUrlForSearch } = await import('../page-supplement');

const LONG = '紹介記事の本文です。'.repeat(60);
const original = (partial: Partial<PageResult> = {}): PageResult => ({
  url: 'https://example.com/a',
  status: 'partial',
  title: '元の題名',
  description: null,
  body: '',
  truncated: false,
  ...partial,
});
const resolver = async () => ['93.184.216.34'];
const fetchImpl = mock(
  async (input: URL) =>
    new Response(input.hostname === 'gone.example' ? 'no' : `<title>紹介</title><p>${LONG}</p>`, {
      status: input.hostname === 'gone.example' ? 404 : 200,
      headers: { 'content-type': 'text/html' },
    }),
) as unknown as typeof fetch & ReturnType<typeof mock>;
const answering = (urls: string[]) => mock(async () => JSON.stringify({ urls }));

const savedAux = process.env.RAPITAS_AUX_AI;
afterEach(() => {
  if (savedAux === undefined) delete process.env.RAPITAS_AUX_AI;
  else process.env.RAPITAS_AUX_AI = savedAux;
  fetchImpl.mockClear();
});

describe('findSupplementPages', () => {
  test('returns at most two readable pages, never the original', async () => {
    const search = answering([
      'https://example.com/a#top',
      'https://one.example/x',
      'https://two.example/y',
      'https://three.example/z',
    ]);
    const out = await findSupplementPages(original(), { search, fetchImpl, resolver });
    expect(out.map((p) => p.url)).toEqual(['https://one.example/x', 'https://two.example/y']);
  });

  test('returns nothing for no result, unreadable and internal URLs, or prose', async () => {
    for (const search of [
      answering([]),
      answering(['https://gone.example/x']),
      answering(['http://127.0.0.1:3001/tasks']),
      mock(async () => '見つかりませんでした'),
      mock(async () => {
        throw new Error('cli down');
      }),
    ]) {
      expect(await findSupplementPages(original(), { search, fetchImpl, resolver })).toEqual([]);
    }
    const requested = fetchImpl.mock.calls.map((c) => String(c[0]));
    expect(requested.some((u) => u.includes('127.0.0.1'))).toBe(false);
  });

  test.each(['blocked', 'ok'] as const)('never searches for a %s page', async (status) => {
    const search = answering(['https://one.example/x']);
    expect(
      await findSupplementPages(original({ status }), { search, fetchImpl, resolver }),
    ).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  test('gives up when the search does not answer, and runs only one search at a time', async () => {
    let release: (value: string) => void = () => {};
    const slow = mock(() => new Promise<string>((resolve) => (release = resolve)));
    const deps = { fetchImpl, resolver, supplementTimeoutMs: 20 };
    expect(await findSupplementPages(original(), { ...deps, search: slow })).toEqual([]);

    const second = answering(['https://one.example/x']);
    expect(await findSupplementPages(original(), { ...deps, search: second })).toEqual([]);
    expect(second).not.toHaveBeenCalled();

    release('{"urls":[]}');
    await Bun.sleep(0);
    const third = answering(['https://one.example/x']);
    expect(await findSupplementPages(original(), { ...deps, search: third })).toHaveLength(1);
  });

  test('sends only the scrubbed URL and the title', async () => {
    const search = answering([]);
    await findSupplementPages(
      original({ url: 'https://u:pw@example.com/a?access_token=abc&x=1#frag' }),
      { search, fetchImpl, resolver },
    );
    expect(search).toHaveBeenCalledWith({ url: 'https://example.com/a', title: '元の題名' });
    expect(scrubUrlForSearch('https://example.com/a?page=2#h')).toBe(
      'https://example.com/a?page=2',
    );
  });

  test('does not search when the auxiliary AI is not the CLI', async () => {
    process.env.RAPITAS_AUX_AI = 'off';
    expect(await findSupplementPages(original(), { fetchImpl, resolver })).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('the real search calls the CLI with search-only tool access', async () => {
    delete process.env.RAPITAS_AUX_AI;
    const out = await findSupplementPages(original(), { fetchImpl, resolver });
    expect(out.map((p) => p.url)).toEqual(['https://one.example/x']);
    expect(cli).toHaveBeenCalledTimes(1);
    expect(cli.mock.calls[0][5]).toBe('search');
  });
});
