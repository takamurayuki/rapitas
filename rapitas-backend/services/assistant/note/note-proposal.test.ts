/**
 * note-proposal tests
 *
 * The draft's reply fields, its diagram retry, its limits, and which URLs may
 * be cited. The model and the page fetch are replaced; assembly is checked
 * against the shared fixed examples.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import cases from './note-proposal.cases.json';
import type { PageResult } from '../../ai/page-reading/page-fetcher';
import type { NoteBlock } from './note-sources';

interface Sent {
  provider?: string;
  tools?: string;
  skipCache?: boolean;
  messages: { content: string }[];
}

let replies: Array<string | Error> = [];
let sent: Sent[] = [];
let fetched: string[] = [];
let pages: Record<string, Partial<PageResult>> = {};

mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async (options: Sent) => {
    sent.push(options);
    const next = replies.length > 1 ? replies.shift() : replies[0];
    if (next instanceof Error) throw next;
    return { content: next ?? '', tokensUsed: 0 };
  },
}));

const page = async (url: string): Promise<PageResult> => {
  fetched.push(url);
  return {
    url,
    status: 'ok',
    title: 'ページ',
    description: null,
    body: '',
    truncated: false,
    ...pages[url],
  };
};

const realFetcher = { ...(await import('../../ai/page-reading/page-fetcher')) };
mock.module('../../ai/page-reading/page-fetcher', () => ({ ...realFetcher, fetchPage: page }));

const { generateNoteProposal, NoteDiagramMissingError, MAX_CONVERSATION_TURNS } =
  await import('./note-proposal');
const { assembleNoteContent, verifySources, MAX_SOURCES } = await import('./note-sources');

const savedEnv = {
  mode: process.env.RAPITAS_AUX_AI,
  local: process.env.RAPITAS_ENABLE_LOCAL_LLM,
};
afterAll(() => {
  if (savedEnv.mode === undefined) delete process.env.RAPITAS_AUX_AI;
  else process.env.RAPITAS_AUX_AI = savedEnv.mode;
  if (savedEnv.local !== undefined) process.env.RAPITAS_ENABLE_LOCAL_LLM = savedEnv.local;
});

beforeEach(() => {
  process.env.RAPITAS_AUX_AI = 'cli';
  delete process.env.RAPITAS_ENABLE_LOCAL_LLM;
  replies = [];
  sent = [];
  fetched = [];
  pages = {};
});

const DIAGRAM = 'flowchart LR\n  A --> B';
const FENCED = `\`\`\`mermaid\n${DIAGRAM}\n\`\`\``;

interface Fields {
  urls?: string[];
  diagramRequested?: boolean;
  /** Mermaid parts placed after the explanation. */
  diagrams?: string[];
}

const reply = (
  body: string,
  { urls = [], diagramRequested = false, diagrams = [] }: Fields = {},
) => {
  const sources = urls.map((url) => ({ url, title: '候補' }));
  const meta = { diagramRequested, title: '題', sources };
  const figures = diagrams.map((code) => `@@MERMAID\n${code}\n`).join('');
  return `META: ${JSON.stringify(meta)}\n@@MARKDOWN\n${body}\n${figures}@@END`;
};

const NOT_ASKED = 'META: {"diagramRequested":false}';

/** The note with no verified source, up to where the first part starts. */
const HEAD = `${assembleNoteContent([], [])}\n\n`;

describe('固定例', () => {
  test.each(cases)('固定例どおりに組み立てる: $name', ({ blocks, sources, expected }) => {
    expect(assembleNoteContent(blocks as NoteBlock[], sources)).toBe(expected);
  });
});

describe('本文は読まずにそのまま置く', () => {
  test.each([
    '## 出典\n\n一次情報かどうかを確かめる。',
    '## 参考文献の書き方\n\n著者と年を書く。',
    '[悪](https://ng.example/) と ![図](https://ng.example/i.png)',
    'https://ng.example/bare と www.ng.example です。',
    '<https://ng.example/a>',
    '[解説](<https://ng.example/b>)',
    '[参照][r]\n\n[r]: https://ng.example/r',
    '[参考]: https://ng.example/r を読むこと。',
    '[注意]: この処理には 2 サイクル必要です。',
    '[解答]: ア',
    // Code lines that a line-reading fence check used to mistake for a block.
    '```const x = 1;```',
    '```SELECT 1```',
    '````インラインコード````',
    '```foo``` の後に説明',
    '```mermaid``` の後に説明',
    '```ts\nconst open = 1;',
    '~~~\n閉じていない',
    '    字下げしたコード\n\n末尾の空白  \n\n',
    '\n\n先頭の空行',
    '1行目\r\n```sql\r\nSELECT 1\r\n```\r\n2行目  ',
  ])('%j', async (body) => {
    replies = [reply(body)];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.content).toBe(`${HEAD}${body}`);
    expect(draft.content.indexOf('## 出典')).toBe(0);
  });

  test('無害化は許可外の HTML だけを外す', async () => {
    replies = [reply('<span data-u="https://ng.example/attr">文</span> https://ng.example/keep')];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.content).toBe(`${HEAD}文 https://ng.example/keep`);
  });
});

describe('図は部品で受け取る', () => {
  test('部品は返事の順に並び、閉じていないフェンスもそのまま連結する', async () => {
    const body = '```閉じていない';
    replies = [reply(body, { diagramRequested: true, diagrams: [DIAGRAM, `\n${DIAGRAM}\n`] })];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.content).toBe(`${HEAD}${body}\n\n${FENCED}\n\n${FENCED}`);
    expect(sent).toHaveLength(1);
  });

  test.each([
    ['部品が無い', []],
    ['空白だけ', ['  \n ']],
    ['フェンス込み', [FENCED]],
  ])('図を頼まれて%sなら1回だけ作り直す', async (_, diagrams) => {
    replies = [
      // A mermaid block written into the markdown does not count: it is not read.
      reply(FENCED, { diagramRequested: true, diagrams }),
      reply('本文', { diagramRequested: true, diagrams: [DIAGRAM] }),
    ];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.content).toBe(`${HEAD}本文\n\n${FENCED}`);
    expect(sent).toHaveLength(2);
    expect(sent[1].skipCache).toBe(true);
  });

  test('diagramRequested が false なら図が無くても作り直さない', async () => {
    replies = [reply('図なし')];
    await generateNoteProposal('図はいらないのでまとめて');
    await generateNoteProposal('図で解説して');
    expect(sent).toHaveLength(2);
  });

  test('2回とも図が無ければ失敗にする（2回目の欄が false でも）', async () => {
    replies = [reply('本文', { diagramRequested: true }), reply('本文')];
    await expect(generateNoteProposal('まとめて')).rejects.toBeInstanceOf(NoteDiagramMissingError);
    expect(sent).toHaveLength(2);
  });
});

describe('下書きの返事の欄', () => {
  test.each([
    ['区切り行が無い', `${NOT_ASKED}\nただの本文`],
    ['区切り行に続きがある', `${NOT_ASKED}\n@@MARKDOWN 本文\n@@END`],
    ['META が JSON でない', 'META: 題\n@@MARKDOWN\n本文'],
    ['diagramRequested が真偽値でない', 'META: {"diagramRequested":"yes"}\n@@MARKDOWN\n本文'],
    ['区切り行が最後の行', `${NOT_ASKED}\n@@MARKDOWN`],
    ['部品が空', `${NOT_ASKED}\n@@MARKDOWN\n@@END`],
    ['部品が空白だけ', reply('  \r\n ')],
    ['@@END が部品より前', `${NOT_ASKED}\n@@END`],
    ['最後の @@END の後ろにだけ部品がある', `${NOT_ASKED}\n@@END\n@@MARKDOWN\n本文`],
  ])('%s なら失敗', async (_, content) => {
    replies = [content];
    await expect(generateNoteProposal('まとめて')).rejects.toThrow('model answered');
  });

  test('図だけの返事は失敗', async () => {
    replies = [`${NOT_ASKED}\n@@MERMAID\n${DIAGRAM}\n@@END`];
    await expect(generateNoteProposal('まとめて')).rejects.toThrow('without a note body');
  });

  test('本文中の @@END は内容として残る', async () => {
    const body = '前\n@@END\n後';
    replies = [`${reply(body)}\n後書き`];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.content).toBe(`${HEAD}${body}`);
  });

  test('区切り行に似た行は内容のまま', async () => {
    const body = '  @@MERMAID\n@@MARKDOWN の説明\n@@ENDING';
    replies = [reply(body)];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.content).toBe(`${HEAD}${body}`);
  });

  test('出典・題・終わりの目印が無くても本文は下書きになる', async () => {
    replies = [`${NOT_ASKED}\n@@MARKDOWN\n## 見出し\n本文\n`];
    const draft = await generateNoteProposal('まとめて');
    // The body is not read for a title.
    expect(draft.title).toBe('ラピとの会話');
    expect(draft.sources).toEqual([]);
    expect(draft.content).toBe(`${HEAD}## 見出し\n本文\n`);
  });

  test('全体をフェンスで囲んだ CRLF の返事を読める', async () => {
    const fenced =
      '```\n' +
      reply('## 見出し\n本文', { urls: ['https://a.example/'], diagrams: [DIAGRAM] }) +
      '\n```';
    replies = [fenced.replace(/\n/g, '\r\n')];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.title).toBe('題');
    const code = DIAGRAM.replace(/\n/g, '\r\n');
    expect(
      draft.content.endsWith(`---\n\n## 見出し\r\n本文\n\n\`\`\`mermaid\n${code}\n\`\`\``),
    ).toBe(true);
    expect(draft.sources).toEqual([{ title: 'ページ', url: 'https://a.example/' }]);
  });
});

describe('下書きの生成', () => {
  test('検索は ollama 経路と web で呼ぶ', async () => {
    replies = [reply('本文')];
    await generateNoteProposal('まとめて');
    expect(sent[0]).toMatchObject({ provider: 'ollama', tools: 'web' });
  });

  test('取得できない URL は一覧に載せず本文は残す', async () => {
    pages['https://dead.example/'] = { status: 'failed' };
    pages['https://blocked.example/'] = { status: 'blocked' };
    const body = '[死](https://dead.example/) と https://blocked.example/ と本文';
    replies = [reply(body, { urls: ['https://dead.example/', 'https://blocked.example/'] })];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.sources).toEqual([]);
    expect(draft.content).toBe(`${HEAD}${body}`);
    expect(draft.content).toContain('確かめられなかった');
  });

  test.each([
    ['cli でない', () => (process.env.RAPITAS_AUX_AI = 'api')],
    ['ローカル LLM が有効', () => (process.env.RAPITAS_ENABLE_LOCAL_LLM = '1')],
  ])('検索できなければ出典を付けない (%s)', async (_, arrange) => {
    arrange();
    replies = [reply('本文 https://a.example/', { urls: ['https://a.example/'] })];
    const draft = await generateNoteProposal('まとめて');
    expect(draft.sources).toEqual([]);
    expect(draft.content).toBe(`${HEAD}本文 https://a.example/`);
    expect(fetched).toEqual([]);
  });

  test('会話と出典の上限', async () => {
    const turns = Array.from({ length: MAX_CONVERSATION_TURNS + 1 }, (_, i) => ({
      role: 'user' as const,
      content: `turn${i}.`,
    }));
    const urls = Array.from({ length: MAX_SOURCES + 1 }, (_, i) => `https://s${i}.example/`);
    replies = [reply('本文', { urls })];
    await generateNoteProposal('まとめて', turns);
    expect(sent[0].messages[0].content).not.toContain('turn0.');
    expect(sent[0].messages[0].content).toContain('turn1.');
    expect(fetched).toEqual(urls.slice(0, MAX_SOURCES));

    sent = [];
    const long = (mark: string) => ({ role: 'assistant' as const, content: mark.repeat(8000) });
    await generateNoteProposal('まとめて', [long('古'), long('中'), long('新')]);
    expect(sent[0].messages[0].content).not.toContain('古');
    expect(sent[0].messages[0].content).toContain('中中');
    expect(sent[0].messages[0].content).toContain('新新');
  });
});

describe('出典の確認', () => {
  test('表題の記号を除き、ページに表題が無ければ欄の題名を使う', async () => {
    pages['https://a.example/(x)'] = { title: '<b>[題]</b>|`x`\n続き' };
    pages['https://b.example/'] = { title: null };
    pages['https://c.example/'] = { title: null };
    const got = await verifySources(
      [
        { url: 'https://a.example/(x)', title: '候補' },
        { url: 'https://b.example/', title: '[欄の題]' },
        { url: 'https://c.example/' },
      ],
      page,
    );
    expect(got.map((s) => s.title)).toEqual(['b題/bx 続き', '欄の題', 'c.example']);
    expect(got[0].url).toBe('https://a.example/(x)');
  });

  test('括弧を含む URL は取得した値のまま出典にする', async () => {
    pages['https://a.example/moved'] = { finalUrl: 'https://a.example/a(b)' };
    const got = await verifySources(
      [{ url: 'https://a.example/moved' }, { url: 'https://a.example/c)d(e' }],
      page,
    );
    expect(got.map((s) => s.url)).toEqual(['https://a.example/a(b)', 'https://a.example/c)d(e']);
  });

  test('括弧と %28 の URL は別の出典になる', async () => {
    const urls = ['https://a.example/a(b)', 'https://a.example/a%28b%29'];
    const got = await verifySources(
      urls.map((url) => ({ url })),
      page,
    );
    expect(got.map((s) => s.url)).toEqual(urls);
  });

  /** [url, destination as written]: no parentheses, or one level of matched pairs. */
  const RAW_LINKS = [
    [String.raw`https://a.example/plain`, String.raw`https://a.example/plain`],
    [String.raw`https://a.example/a?q=\x`, String.raw`https://a.example/a?q=\x`],
    [String.raw`https://a.example/a(b)`, String.raw`https://a.example/a(b)`],
    [String.raw`https://a.example/a_(b)`, String.raw`https://a.example/a_(b)`],
    [String.raw`https://a.example/(a)(b)`, String.raw`https://a.example/(a)(b)`],
  ];
  /** Anything else with parentheses would end or garble the destination. */
  const ESCAPED_LINKS = [
    [String.raw`https://a.example/a)b`, String.raw`https://a.example/a\)b`],
    [String.raw`https://a.example/a(b`, String.raw`https://a.example/a\(b`],
    [String.raw`https://a.example/a)(b`, String.raw`https://a.example/a\)\(b`],
    [String.raw`https://a.example/a((b))`, String.raw`https://a.example/a\(\(b\)\)`],
    [String.raw`https://a.example/a?q=\(x)`, String.raw`https://a.example/a?q=\\\(x\)`],
    [String.raw`https://a.example/a(b))`, String.raw`https://a.example/a\(b\)\)`],
    [String.raw`https://a.example/((a)`, String.raw`https://a.example/\(\(a\)`],
    [String.raw`https://a.example/)`, String.raw`https://a.example/\)`],
    [String.raw`https://a.example/(`, String.raw`https://a.example/\(`],
  ];

  test.each([...RAW_LINKS, ...ESCAPED_LINKS])(
    '下書きの出典は括弧を書き換えない: %s',
    async (url, destination) => {
      replies = [reply('本文', { urls: [url] })];
      const draft = await generateNoteProposal('まとめて');
      expect(draft.sources).toEqual([{ title: 'ページ', url }]);
      expect(draft.content.split('\n')).toContain(`- [ページ](${destination})`);
    },
  );

  test.each([...RAW_LINKS, ...ESCAPED_LINKS])(
    '出典のリンク先は必要なときだけエスケープする: %s',
    (url, destination) => {
      const content = assembleNoteContent([], [{ title: '題', url }]);
      expect(content.split('\n')).toContain(`- [題](${destination})`);
    },
  );

  test('重複、http 以外、取得の例外は載せない', async () => {
    const a = { url: 'https://a.example/' };
    const got = await verifySources([a, a, { url: 'file:///etc/passwd' }], page);
    expect(got).toHaveLength(1);
    const failed = await verifySources([a], async () => {
      throw new Error('down');
    });
    expect(failed).toEqual([]);
  });
});
