/**
 * page-text-extractor tests
 *
 * What counts as the page's own words, and what is only the frame around them.
 */
import { describe, expect, test } from 'bun:test';
import { MIN_BODY_CHARS, extractPageText, isFullBody } from '../page-text-extractor';

const page = (body: string, head = '<title>題名</title>') =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

describe('extractPageText', () => {
  test('drops scripts, styles, navigation and comments', () => {
    const out = extractPageText(
      page(
        '<!-- メモ --><script>var a = "<p>x</p>";</script><style>p{}</style>' +
          '<nav><a>メニュー</a></nav><header>頭</header><footer>足</footer><aside>横</aside>' +
          '<form>入力</form><svg><title>図</title></svg><noscript>案内</noscript>' +
          '<template>型</template><iframe>枠</iframe><p>本当の本文 &amp; &#x3042;</p>',
      ),
    );
    expect(out.title).toBe('題名');
    expect(out.body).toBe('本当の本文 & あ');
  });

  test('prefers og:title and og:description', () => {
    const out = extractPageText(
      page(
        '<p>x</p>',
        '<title>T</title><meta property="og:title" content="OG &quot;題&quot;">' +
          '<meta name="description" content="説明A"><meta property="og:description" content="説明B">',
      ),
    );
    expect(out.title).toBe('OG "題"');
    expect(out.description).toBe('説明B');
  });

  test('uses the article when it is long enough', () => {
    const article = 'あ'.repeat(MIN_BODY_CHARS);
    const out = extractPageText(page(`<div>おまけ</div><article><p>${article}</p></article>`));
    expect(out.body).toBe(article);
  });

  test('yields no body for a title-and-image page (x.com style)', () => {
    const out = extractPageText(
      page(
        '<div id="root"><img src="a.png"></div><noscript>JavaScript is not available.</noscript>',
        '<title>投稿者さんの記事</title><meta property="og:image" content="a.png">',
      ),
    );
    expect(out.title).toBe('投稿者さんの記事');
    expect(out.body).toBe('');
  });

  test('discards a short "enable JavaScript" notice outside noscript', () => {
    const out = extractPageText(
      page(`<div>JavaScript is not available. ${'Please switch browsers. '.repeat(15)}</div>`),
    );
    expect(out.body).toBe('');
    expect(extractPageText(page('<p>JavaScript を有効にしてください。</p>')).body).toBe('');
  });

  test('treats 299 characters as partial and 300 as a full body', () => {
    expect(isFullBody(extractPageText(page(`<p>${'a'.repeat(299)}</p>`)).body)).toBe(false);
    expect(isFullBody(extractPageText(page(`<p>${'a'.repeat(300)}</p>`)).body)).toBe(true);
  });

  test('finishes quickly on many unclosed script tags', () => {
    const started = performance.now();
    const out = extractPageText(`<p>前</p>${'<script>'.repeat(200_000)}`);
    expect(out.body).toBe('前');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test('copes with an empty document and a lone "<"', () => {
    expect(extractPageText('')).toEqual({ title: null, description: null, body: '' });
    expect(extractPageText('<p>1 < 2</p>').body).toBe('1 < 2');
  });
});
