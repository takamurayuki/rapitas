/**
 * url-extraction tests
 *
 * Which characters of a chat message are the link, and what is left once the
 * link is taken out.
 */
import { describe, expect, test } from 'bun:test';
import { MAX_PAGES, extractUrls, replaceUrls, stripUrls } from '../url-extraction';

describe('extractUrls', () => {
  test('stops at Japanese text written right after the URL', () => {
    const text = 'https://x.com/a/status/1を翻訳して';
    expect(extractUrls(text).urls).toEqual(['https://x.com/a/status/1']);
    expect(stripUrls(text).trim()).toBe('を翻訳して');
  });

  test('drops full-width brackets, trailing punctuation and unmatched brackets', () => {
    expect(extractUrls('（https://example.com/a）').urls).toEqual(['https://example.com/a']);
    expect(extractUrls('see https://example.com/a.').urls).toEqual(['https://example.com/a']);
    expect(extractUrls('[x](https://example.com/b)').urls).toEqual(['https://example.com/b']);
  });

  test('keeps a bracket pair that belongs to the URL', () => {
    const url = 'https://ja.wikipedia.org/wiki/Foo_(bar)';
    expect(extractUrls(`(${url})`).urls).toEqual([url]);
  });

  test('removes duplicates, keeps the order and counts what is over the limit', () => {
    const text = [1, 2, 1, 3, 4, 5].map((n) => `https://example.com/${n}`).join(' ');
    const out = extractUrls(text);
    expect(MAX_PAGES).toBe(3);
    expect(out.urls).toEqual([1, 2, 3].map((n) => `https://example.com/${n}`));
    expect(out.omitted).toBe(2);
  });

  test('finds nothing in plain text, an empty string or a bare scheme', () => {
    expect(extractUrls('こんにちは')).toEqual({ urls: [], omitted: 0 });
    expect(extractUrls('')).toEqual({ urls: [], omitted: 0 });
    expect(extractUrls('http:// とは').urls).toEqual([]);
    expect(extractUrls('ftp://example.com/a').urls).toEqual([]);
  });

  test('replaceUrls swaps each URL and keeps the punctuation after it', () => {
    expect(replaceUrls('https://example.com/a. 読んで', '(リンク)')).toBe('(リンク). 読んで');
  });
});
