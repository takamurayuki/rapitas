/**
 * research-official.test
 *
 * The official lookup only reaches the listed https hosts, and keeps only the
 * values the fetched page actually says.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';

let answer = '{}';
let modelCalls: { tools?: unknown; content: string }[] = [];
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: { tools?: unknown; messages: { content: string }[] }) => {
    modelCalls.push({ tools: o.tools, content: o.messages.map((m) => m.content).join('\n') });
    if (answer === 'throw') throw new Error('model down');
    return { content: answer, tokensUsed: 0 };
  },
}));

const { researchOfficialExam, fetchOfficialPage, isOfficialUrl, OFFICIAL_PAGES } =
  await import('./research-official');
const { readPeriod } = await import('./official-period');

const resolver = async () => ['93.184.216.34'];
const APPLY = '2027年1月27日（水曜日）～2027年2月16日（火曜日）';
const EXAM_A = '2027年2月6日（土曜日）～2027年2月19日（金曜日）';
const EXAM_B = '2027年3月3日（水曜日）～2027年3月15日（月曜日）';

const html = (text: string) =>
  new Response(`<html><body><main><p>${text}</p></main></body></html>`, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });

/** A fetch that records every address actually sent to. */
const recording = (respond: (url: string) => Response | Promise<Response>) => {
  const sent: string[] = [];
  const fetchImpl = (async (input: URL) => {
    sent.push(input.toString());
    return respond(input.toString());
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
};

const lookup = (pageText: string) =>
  researchOfficialExam('応用情報技術者試験', {
    resolver,
    fetchImpl: recording(() => html(pageText)).fetchImpl,
  });

beforeEach(() => {
  answer = '{}';
  modelCalls = [];
});

describe('destinations', () => {
  test('一覧の https ページは取得し、依頼の内容はサイトに送らない', async () => {
    const { sent, fetchImpl } = recording(() => html('本文'));

    await researchOfficialExam('秘密の試験名', { resolver, fetchImpl });

    expect(sent.sort()).toEqual([...OFFICIAL_PAGES].sort());
    expect(sent.every((u) => u.startsWith('https://www.ipa.go.jp/'))).toBe(true);
    expect(modelCalls[0].tools).toBeUndefined();
  });

  test.each([
    'https://example.com/shiken/',
    'http://www.ipa.go.jp/shiken/',
    'https://www.ipa.go.jp.example.com/',
    'https://user:pw@www.ipa.go.jp/',
    'https://www.ipa.go.jp:8443/',
  ])('一覧外のホストは取得しない: %s', async (url) => {
    const { sent, fetchImpl } = recording(() => html('本文'));

    const page = await fetchOfficialPage(url, { resolver, fetchImpl });

    expect(sent).toEqual([]);
    expect(page.body).toBe('');
    expect(isOfficialUrl(url)).toBe(false);
  });

  test('ホスト名の大文字は許可する', () => {
    expect(isOfficialUrl('https://WWW.IPA.GO.JP/shiken/')).toBe(true);
    expect(isOfficialUrl('https://ipa.go.jp/')).toBe(true);
  });

  test.each(['https://example.com/x', 'http://www.ipa.go.jp/x'])(
    '一覧外への転送は取得しない: %s',
    async (location) => {
      const { sent, fetchImpl } = recording(
        () => new Response(null, { status: 302, headers: { location } }),
      );

      const page = await fetchOfficialPage(OFFICIAL_PAGES[0], { resolver, fetchImpl });

      expect(sent).toEqual([OFFICIAL_PAGES[0]]);
      expect(page.body).toBe('');
    },
  );
});

describe('extraction', () => {
  test('引用が本文にあれば期間になり、複数の実施期間は最も遅い終了日', async () => {
    answer = JSON.stringify({
      application: { page: 1, quote: APPLY },
      exam: [
        { page: 1, quote: EXAM_B },
        { page: 1, quote: EXAM_A },
      ],
      finalRound: { page: 1, quote: '2027年度から新試験制度に移行します。' },
    });

    const facts = await lookup(`${APPLY} ${EXAM_A} ${EXAM_B} 2027年度から新試験制度に移行します。`);

    expect(facts.application).toEqual({
      start: '2027-01-27',
      end: '2027-02-16',
      sourceUrl: OFFICIAL_PAGES[0],
    });
    expect(facts.exam).toMatchObject({ start: '2027-02-06', end: '2027-03-15' });
    expect(facts.finalRound?.sourceUrl).toBe(OFFICIAL_PAGES[0]);
  });

  test('予約の決まりは本文にある引用だけ残す', async () => {
    const quote = '科目A群と科目B群を同時に予約していただきます。';
    answer = JSON.stringify({ booking: { page: 1, quote } });

    expect((await lookup(quote)).booking?.quote).toBe(quote);
    expect((await lookup('別の本文')).booking).toBeUndefined();
  });

  test('本文に無い値と年の無い値は捨てる', async () => {
    answer = JSON.stringify({
      application: { page: 1, quote: '2027年5月1日～2027年5月9日' },
      exam: [{ page: 1, quote: '3月3日～3月15日' }],
      finalRound: { page: 9, quote: APPLY },
    });

    expect(await lookup(`${APPLY} 3月3日～3月15日`)).toEqual({});
    expect(readPeriod('2027年3月3日')).toBeNull();
    expect(readPeriod('令和8年度 3月3日～3月15日')).toBeNull();
    expect(readPeriod('2027年2月30日～2027年3月15日')).toBeNull();
    expect(readPeriod('2027年3月15日～2027年3月3日')).toBeNull();
  });

  test.each([
    '2027年1月27日申込開始。2027年3月15日試験終了。',
    '2027年1月27日掲載、2027年2月16日更新',
    '2027年2月19日科目A終了、2027年3月3日科目B開始',
    '2027年1月27日及び2月16日に説明会を開催',
    '2027年3月15日試験終了。4月20日合格発表',
    '2027年3月15日更新、1月27日受付開始',
  ])('期間を表さない2つの日付は捨てる: %s', async (text) => {
    answer = JSON.stringify({
      application: { page: 1, quote: text },
      exam: [{ page: 1, quote: text }],
    });

    expect(readPeriod(text)).toBeNull();
    expect(await lookup(text)).toEqual({});
  });

  test.each([
    '2027年1月27日から2月16日まで',
    '2027年1月27日（水曜日）正午～2月16日（火曜日）17時',
    '2027年1月27日 10:00 - 2027年2月16日 17:00',
  ])('範囲の書き方は読む: %s', (text) => {
    expect(readPeriod(text)).toEqual({ start: '2027-01-27', end: '2027-02-16' });
  });

  test('実施期間より後に始まる申込期間は捨てる', async () => {
    const later = '2027年4月1日～2027年4月9日';
    answer = JSON.stringify({
      application: { page: 1, quote: later },
      exam: [{ page: 1, quote: EXAM_B }],
    });

    const facts = await lookup(`${later} ${EXAM_B}`);

    expect(facts.application).toBeUndefined();
    expect(facts.exam?.end).toBe('2027-03-15');
  });

  test('表記の違いを同じ日付に読む', async () => {
    const expected = { start: '2027-01-27', end: '2027-02-16' };

    expect(readPeriod('２０２７年１月２７日（水）～２月１６日（火）')).toEqual(expected);
    expect(readPeriod('令和9年1月27日(水曜日)10時〜令和9年2月16日（火曜日・祝日）17時')).toEqual(
      expected,
    );
    expect(readPeriod('2026年12月1日～1月9日')).toEqual({ start: '2026-12-01', end: '2027-01-09' });

    // A wave dash in the quote against a full-width tilde on the page.
    answer = JSON.stringify({ exam: { page: 1, quote: '2027年3月3日〜2027年3月15日' } });
    expect((await lookup('２０２７年３月３日 ～ ２０２７年３月１５日')).exam?.end).toBe(
      '2027-03-15',
    );
  });

  test('遅い応答でも出典が入れ替わらない', async () => {
    answer = JSON.stringify({ exam: [{ page: 1, quote: EXAM_B }] });
    const { fetchImpl } = recording(async (url) => {
      if (url !== OFFICIAL_PAGES[0]) return html('別のページ');
      await new Promise((r) => setTimeout(r, 30));
      return html(EXAM_B);
    });

    const facts = await researchOfficialExam('x', { resolver, fetchImpl });

    expect(facts.exam?.sourceUrl).toBe(OFFICIAL_PAGES[0]);
  });

  test('失敗は空の結果になる', async () => {
    const offline = recording(() => {
      throw new Error('offline');
    });
    const missing = recording(() => new Response('', { status: 404 }));
    for (const { fetchImpl } of [offline, missing]) {
      expect(await researchOfficialExam('x', { resolver, fetchImpl })).toEqual({});
    }
    expect(modelCalls).toEqual([]);

    for (const bad of ['throw', 'not json', '{"exam":[null],"application":5}']) {
      answer = bad;
      expect(await lookup(EXAM_B)).toEqual({});
    }
  });
});

describe('subjects and materials', () => {
  const PAST = '過去問題は本ページで公開しています。';
  const run = (obtain: string[], pageText: string) =>
    researchOfficialExam(
      '応用情報技術者試験',
      { resolver, fetchImpl: recording(() => html(pageText)).fetchImpl },
      obtain,
    );

  test('科目ごとの実施期間を分けて持つ', async () => {
    answer = JSON.stringify({
      exam: [
        { page: 1, quote: EXAM_A, subject: '科目A' },
        { page: 1, quote: EXAM_B, subject: '科目B' },
      ],
    });

    const facts = await lookup(`${EXAM_A} ${EXAM_B}`);

    expect(facts.sittings?.map((s) => [s.subject, s.start, s.end])).toEqual([
      ['科目A', '2027-02-06', '2027-02-19'],
      ['科目B', '2027-03-03', '2027-03-15'],
    ]);
    expect(facts.exam).toMatchObject({ start: '2027-02-06', end: '2027-03-15' });
  });

  test('科目が1つなら分けない', async () => {
    answer = JSON.stringify({
      exam: [
        { page: 1, quote: EXAM_A, subject: '科目A' },
        { page: 1, quote: EXAM_B, subject: '科目Ａ群' },
        { page: 1, quote: EXAM_B, subject: null },
      ],
    });

    expect((await lookup(`${EXAM_A} ${EXAM_B}`)).sittings).toBeUndefined();
  });

  test('照合できた公開先だけを持ち、入手物の名前を渡す', async () => {
    answer = JSON.stringify({
      materials: [
        { name: '過去問', page: 1, quote: PAST },
        { name: '過去問', page: 1, quote: PAST },
        { name: '依頼していない物', page: 1, quote: PAST },
      ],
    });

    const facts = await run(['過去問'], PAST);

    expect(facts.materials).toEqual([
      { name: '過去問', quote: PAST, sourceUrl: OFFICIAL_PAGES[0] },
    ]);
    expect(modelCalls[0].content).toContain('入手物: 過去問');
  });

  test('本文に無い公開先は捨てる', async () => {
    answer = JSON.stringify({ materials: [{ name: '過去問', page: 1, quote: PAST }] });

    expect((await run(['過去問'], '別の本文')).materials).toBeUndefined();
  });

  test('入手物が無ければ行を足さない', async () => {
    await run([], '本文');

    expect(modelCalls[0].content).not.toContain('入手物:');
  });
});
