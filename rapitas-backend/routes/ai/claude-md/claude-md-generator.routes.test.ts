/**
 * claude-md-generator.routes.test
 *
 * Pins the request/response contract carried over from the two Next.js routes
 * (generate-proposals, generate-option-candidates): prompt assembly, what is
 * handed to the model, and every fallback answer. The model is injected.
 */
import { describe, expect, it, mock } from 'bun:test';
import { createClaudeMdGeneratorRoutes } from './claude-md-generator.routes';
import {
  buildCandidatePrompt,
  type Ask,
  type AskResult,
} from '../../../services/claude-md-generator';
import { aiDomainRoutes } from '..';
import { wrapAppWithWorkspaceScope } from '../../../services/tenancy/workspace-request-wrapper';

const PROPOSALS = '/ai/claude-md/generate-proposals';
const CANDIDATES = '/ai/claude-md/generate-option-candidates';

const proposal = {
  id: 'A',
  name: 'n',
  tagline: 't',
  concept: 'c',
  unique: 'u',
  difficulty: 'easy',
  tech_hint: ['x'],
};
const proposalInput = {
  genre: 'ゲーム',
  subs: 'パズル',
  elems: 'AI',
  plat: 'Web',
  scale: '小',
  prio: '速度',
};

const answering = (result: AskResult) => mock<Ask>(async () => result);
const replying = (text: string) => answering({ kind: 'ok', text });
const throwing = (error: Error) =>
  mock<Ask>(async () => {
    throw error;
  });

async function post(ask: Ask, path: string, body: unknown, headers?: Record<string, string>) {
  const response = await createClaudeMdGeneratorRoutes({ ask }).handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: headers ?? { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  return { status: response.status, json: await response.json() };
}

describe('POST /ai/claude-md/generate-proposals', () => {
  const failed = (errorCode: string) => ({ proposals: [], aiFailed: true, errorCode });

  it('sends the six-line message and the strategist prompt with a 60s deadline', async () => {
    const ask = replying(JSON.stringify({ proposals: [proposal] }));
    await post(ask, PROPOSALS, proposalInput);

    const sent = ask.mock.calls[0][0];
    expect(sent.message).toBe(
      'ジャンル: ゲーム\nサブジャンル: パズル\n追加要素: AI\nプラットフォーム: Web\n規模: 小\n優先事項: 速度',
    );
    expect(sent.systemPrompt.startsWith('あなたは世界トップクラスのプロダクトストラテジスト')).toBe(
      true,
    );
    expect(sent.systemPrompt.endsWith('JSONのみ出力。')).toBe(true);
    expect(sent.timeoutMs).toBe(60_000);
  });

  it('returns the model JSON as is, extra keys included', async () => {
    const reply = { proposals: [proposal], note: 'kept' };
    const { status, json } = await post(
      replying(`\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``),
      PROPOSALS,
      proposalInput,
    );

    expect(status).toBe(200);
    expect(json).toEqual(reply);
    expect(Object.keys(json.proposals[0])).toEqual(Object.keys(proposal));
  });

  it('extracts JSON embedded in prose', async () => {
    const reply = { proposals: [proposal] };
    const { json } = await post(
      replying(`案です。${JSON.stringify(reply)}以上`),
      PROPOSALS,
      proposalInput,
    );
    expect(json).toEqual(reply);
  });

  it.each([
    ['unreadable reply', replying('分かりません'), 'parse_failed'],
    ['no proposals', replying('{"proposals":[]}'), 'parse_failed'],
    ['proposal missing a field', replying('{"proposals":[{"id":"A"}]}'), 'parse_failed'],
    ['rejected call', answering({ kind: 'rejected' }), 'server_error'],
    ['empty reply', answering({ kind: 'empty' }), ''],
    ['deadline', throwing(new DOMException('x', 'TimeoutError')), 'timeout'],
    ['unexpected error', throwing(new Error('boom')), 'connection_failed'],
  ])('answers 200 with the fallback shape: %s', async (_name, ask, errorCode) => {
    const { status, json } = await post(ask, PROPOSALS, proposalInput);

    expect(status).toBe(200);
    expect(json).toEqual(failed(errorCode));
  });

  it.each([['{broken'], ['null'], ['']])('answers 500 for the body %p', async (body) => {
    const ask = replying('x');
    const { status, json } = await post(ask, PROPOSALS, body);

    expect(status).toBe(500);
    expect(json).toEqual({ error: 'server_error' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('reads a body sent without a Content-Type header', async () => {
    const ask = replying(JSON.stringify({ proposals: [proposal] }));
    const { status } = await post(ask, PROPOSALS, JSON.stringify(proposalInput), {});

    expect(status).toBe(200);
    expect(ask.mock.calls[0][0].message).toContain('ジャンル: ゲーム');
  });
});

describe('POST /ai/claude-md/generate-option-candidates', () => {
  const input = { concept: ' 会議の道具 ', level: 'subs' };
  const reply = '{"candidates":[{"id":"a","label":"あ","reason":"理由"}]}';

  it('answers only a candidates key on success', async () => {
    const { status, json } = await post(replying(reply), CANDIDATES, input);

    expect(status).toBe(200);
    expect(Object.keys(json)).toEqual(['candidates']);
    expect(json.candidates).toEqual([{ id: 'ai_a', label: 'あ', reason: '理由' }]);
  });

  it('sends the concept alone, then appends the picks, with a 25s deadline', async () => {
    const ask = replying(reply);
    await post(ask, CANDIDATES, input);
    await post(ask, CANDIDATES, { ...input, picked: { genre: '健康', subs: ['睡眠', '食事'] } });
    await post(ask, CANDIDATES, { ...input, picked: { subs: [] } });

    expect(ask.mock.calls.map(([sent]) => sent.message)).toEqual([
      '作りたいもの: 会議の道具',
      '作りたいもの: 会議の道具\n選んだ領域: 健康\n選んだ切り口: 睡眠, 食事',
      '作りたいもの: 会議の道具',
    ]);
    expect(ask.mock.calls[0][0].systemPrompt).toBe(buildCandidatePrompt('subs'));
    expect(ask.mock.calls[0][0].timeoutMs).toBe(25_000);
  });

  it.each([
    ['blank concept', { concept: '   ', level: 'subs' }, 'no_concept'],
    ['missing concept', {}, 'no_concept'],
    ['unknown level', { concept: 'x', level: 'platform' }, 'bad_level'],
    ['broken body', '{broken', 'server_error'],
    ['null body', 'null', 'server_error'],
    ['non-string concept', { concept: 3, level: 'subs' }, 'server_error'],
    ['non-array subs', { concept: 'x', level: 'subs', picked: { subs: 'abc' } }, 'server_error'],
  ])('does not call the model: %s', async (_name, body, errorCode) => {
    const ask = replying(reply);
    const { status, json } = await post(ask, CANDIDATES, body);

    expect(status).toBe(200);
    expect(json).toEqual({ candidates: [], errorCode });
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([
    ['rejected call', answering({ kind: 'rejected' }), 'server_error'],
    ['empty reply', answering({ kind: 'empty' }), 'server_error'],
    ['nothing parsed', replying('{"candidates":[]}'), 'parse_failed'],
    ['deadline', throwing(new DOMException('x', 'TimeoutError')), 'timeout'],
    ['unexpected error', throwing(new Error('boom')), 'connection_failed'],
  ])('answers 200 with an empty list: %s', async (_name, ask, errorCode) => {
    const { status, json } = await post(ask, CANDIDATES, input);

    expect(status).toBe(200);
    expect(json).toEqual({ candidates: [], errorCode });
  });
});

// NOTE: The server's idleTimeout (30s) is shorter than the proposal deadline
// (60s), yet no server.timeout() exemption is needed: Bun does not apply the idle
// timeout to a POST with a body while its handler is pending (measured at the
// production values: 30s timeout, 65s answer). A Bun upgrade that changes this
// turns this test red. A short idleTimeout stands in for the 30s.
describe('slow proposals behind the real front door', () => {
  it('delivers the answer past idleTimeout, while an idle GET is still cut', async () => {
    const routes = createClaudeMdGeneratorRoutes({
      ask: async () => {
        await Bun.sleep(10_000);
        return { kind: 'ok', text: JSON.stringify({ proposals: [proposal] }) };
      },
    });
    const server = wrapAppWithWorkspaceScope({
      fetch: async (request: Request) => {
        if (request.method !== 'GET') return routes.fetch(request);
        await Bun.sleep(10_000);
        return new Response('late');
      },
    }).listen({ port: 0, hostname: '127.0.0.1', idleTimeout: 4 });
    const url = `http://127.0.0.1:${server.server!.port}${PROPOSALS}`;

    try {
      const [slow, control] = await Promise.allSettled([
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(proposalInput),
        }).then((r) => r.json()),
        fetch(url).then((r) => r.text()),
      ]);

      expect(slow).toEqual({ status: 'fulfilled', value: { proposals: [proposal] } });
      expect(control.status).toBe('rejected');
    } finally {
      await server.stop(true);
    }
  }, 30_000);
});

describe('registration', () => {
  it('is mounted through the ai domain barrel', () => {
    const posts = aiDomainRoutes.routes.filter((r) => r.method === 'POST').map((r) => r.path);

    expect(posts).toContain(PROPOSALS);
    expect(posts).toContain(CANDIDATES);
  });
});
