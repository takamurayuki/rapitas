/**
 * generate-claude-md.routes.test
 *
 * Pins the request/response contract carried over from the Next.js route
 * generate-claude-md, including what /ai/chat used to answer on its behalf.
 * Only the model is replaced; the rate limiter and error handler are real.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { Elysia } from 'elysia';
import { aiClientStub } from '../../../tests/helpers/ai-client-stub';
import { errorHandler } from '../../../middleware/error-handler';
import type { AIRequestOptions, AIResponse } from '../../../utils/ai-client/types';

const documents = {
  tech_rationale: 'r',
  score: 90,
  requirements: 'req',
  design: 'des',
  adr: 'adr',
  scaffold: [{ path: 'package.json', content: '{}' }],
  claude_md: '# CLAUDE.md',
};
// The model claims 90, but the served score is derived from the consistency check:
// 'req' has no features / criteria / reachability section (3 errors) -> 100 - 45.
const served = {
  ...documents,
  score: 55,
  // The system appends its two sections after whatever the model wrote.
  claude_md: [
    '# CLAUDE.md',
    '',
    '# Development Commands',
    '',
    '依存は rapitas が用意する。担当は install を実行しない。',
    '',
    '# Git Policy',
    '',
    '- ブランチの基点は `develop`。PR は `develop` 向けに作る。',
    '- マージは検査の通過後に rapitas が行う。',
    '- コミット規約: feat / fix / docs / refactor / test / chore（imperative mood・英語）',
  ].join('\n'),
};
const replyWith = (content: string) => async (): Promise<AIResponse> => ({
  content,
  tokensUsed: 0,
});
const send = mock((_options: AIRequestOptions) => replyWith(JSON.stringify(documents))());
mock.module('../../../utils/ai-client', () => aiClientStub({ sendAIMessage: send }));

const { default: route } = await import('./generate-claude-md.routes');
const { aiDomainRoutes } = await import('..');

const PATH = '/claude-md-generator/generate-claude-md';
const app = new Elysia().use(errorHandler).use(route);

const input = {
  genre: 'ゲーム',
  subs: 'パズル',
  elems: 'AI連携',
  plat: 'Webのみ',
  scale: 'small',
  prio: '開発速度',
  proposal: {
    // The screen sends a number although the server type says string.
    id: 7,
    name: 'アプリ名X',
    tagline: 'タグ',
    concept: 'コンセプトX',
    unique: '独自X',
    difficulty: 'easy',
    tech_hint: ['技術A', '技術B'],
  },
};

let keySeq = 0;
// One limiter bucket per request unless a test shares a key on purpose.
async function post(body: unknown, headers: Record<string, string> = {}) {
  const response = await app.handle(
    new Request(`http://localhost${PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': `test-${++keySeq}`,
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  return { status: response.status, headers: response.headers, json: await response.json() };
}

// NOTE: Each generation now asks the model four times (one per stage), and every
// stage reads its own keys out of the same JSON, so a reply that replaces the
// default must hold for all of them: mockImplementation, not Once.
beforeEach(() => {
  send.mockReset();
  send.mockImplementation(() => replyWith(JSON.stringify(documents))());
});

describe(`POST ${PATH}`, () => {
  it('returns the documents from a fenced reply surrounded by prose', async () => {
    send.mockImplementation(replyWith(`\`\`\`json\n${JSON.stringify(documents)}\n\`\`\``));
    const fenced = await post(input);
    send.mockImplementation(replyWith(`以下です。${JSON.stringify(documents)}以上`));
    const prose = await post(input);

    expect(fenced.status).toBe(200);
    expect(fenced.json).toEqual(served);
    expect(prose.json).toEqual(served);
  });

  it('passes every input field to the model', async () => {
    const { status } = await post({
      ...input,
      context: { users: '同時50人', domainRules: '法令Y' },
      reviewAnswers: '回答Z',
    });

    expect(status).toBe(200);
    const message = send.mock.calls[0][0].messages[0].content;
    for (const value of [
      'ゲーム / パズル',
      'AI連携',
      'Webのみ',
      'small',
      '開発速度',
      'アプリ名X',
      'コンセプトX',
      '独自X',
      '技術A、技術B',
      '- 想定ユーザー数: 同時50人',
      '- 業務ルール・法令: 法令Y',
      '回答Z',
    ]) {
      expect(message).toContain(value);
    }
  });

  it('drops only the malformed scaffold entries', async () => {
    const scaffold = [
      { path: 'a.ts', content: 'a' },
      { path: '  ', content: 'blank' },
      { path: 'b.ts' },
      null,
      { content: 'no path' },
    ];
    send.mockImplementation(replyWith(JSON.stringify({ ...documents, scaffold })));

    const { json } = await post(input);

    expect(json.scaffold).toEqual([{ path: 'a.ts', content: 'a' }]);
  });

  const degraded = (json: Record<string, unknown>) => [json.degraded, json.degradedReason];

  it.each([['分かりません'], ['{"claude_md":"# C"}'], ['{"claude_md":""}']])(
    'answers 200 with the fallback when the reply is unreadable: %p',
    async (reply) => {
      send.mockImplementation(replyWith(reply));

      const { status, json } = await post(input);

      expect(status).toBe(200);
      expect(degraded(json)).toEqual([true, 'AIの応答を4文書JSONとして解釈できませんでした']);
      expect(json.score).toBe(20);
      expect(json.claude_md).toContain('アプリ名X');
    },
  );

  it('answers 200 with "unknown" for an empty reply', async () => {
    send.mockImplementation(replyWith(''));

    const { status, json } = await post(input);

    expect(status).toBe(200);
    expect(degraded(json)).toEqual([true, 'バックエンドがエラーを返しました: unknown']);
  });

  it('answers 200 with the provider message when the model call fails', async () => {
    send.mockImplementation(async () => {
      throw new Error('Claude CLI timed out');
    });

    const { status, json } = await post(input);

    expect(status).toBe(200);
    expect(degraded(json)).toEqual([
      true,
      'バックエンドがエラーを返しました: Claude CLI timed out',
    ]);
  });

  it('answers 200, not 429, on the 21st call of one key', async () => {
    const headers = { 'x-forwarded-for': 'same-key' };
    for (let i = 0; i < 20; i++) await post(input, headers);

    const limited = await post(input, headers);

    expect(limited.status).toBe(200);
    expect(limited.headers.get('Retry-After')).toBeNull();
    expect(degraded(limited.json)).toEqual([
      true,
      'バックエンドがエラーを返しました: リクエストが多すぎます。しばらくしてから再試行してください。',
    ]);
    // 20 generations x 4 stages; the limiter slot is taken once per generation.
    expect(send).toHaveBeenCalledTimes(80);
  });

  it('answers 200 with "Validation error" past 100,000 characters', async () => {
    const { status, json } = await post({ ...input, reviewAnswers: 'a'.repeat(100_000) });

    expect(status).toBe(200);
    expect(degraded(json)).toEqual([true, 'バックエンドがエラーを返しました: Validation error']);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([['{broken'], ['null'], [''], ['{"genre":"x"}']])(
    'answers 500 for the body %p',
    async (body) => {
      const { status, json } = await post(body);

      expect(status).toBe(500);
      expect(json).toEqual({ error: 'ドキュメントの生成に失敗しました' });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('reads a body sent without a Content-Type header', async () => {
    const response = await app.handle(
      new Request(`http://localhost${PATH}`, {
        method: 'POST',
        headers: { 'x-forwarded-for': 'no-content-type' },
        body: new TextEncoder().encode(JSON.stringify(input)),
      }),
    );

    expect(await response.json()).toEqual(served);
  });

  it('is mounted once through the ai domain barrel', () => {
    const posts = aiDomainRoutes.routes.filter((r) => r.method === 'POST' && r.path === PATH);

    expect(posts).toHaveLength(1);
  });
});
