/**
 * review-spec-service.test
 *
 * Pins what the Next.js route review-spec did: the two halves of the review
 * degrade independently, and the model receives exactly what POST /ai/chat
 * would have handed it.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { Elysia } from 'elysia';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';
import type { AIRequestOptions, AIResponse } from '../../utils/ai-client/types';

const chatSend = mock(async (_options: AIRequestOptions): Promise<AIResponse> => {
  return { content: '', tokensUsed: 0 };
});
mock.module('../../utils/ai-client', () => aiClientStub({ sendAIMessage: chatSend }));

const { reviewSpec } = await import('./review-spec-service');
const { reviewSystemPrompt } = await import('./review-prompt');
const { aiChatRoutes } = await import('../../routes/ai/ai-chat');

const docs = { requirements: '要件X', design: '設計Y', adr: 'ADR-Z' };
const finding = { code: 'F1', severity: 'error', message: '受け入れ基準がありません' };
const question = { id: 'scale', question: '規模は', impact: '構成', options: ['10', '100'] };
const reply = JSON.stringify({ questions: [question] });
const expectedMessage = '## requirements.md\n要件X\n\n## design.md\n設計Y\n\n## adr.md\nADR-Z';

const checker = (data: unknown, status = 200) =>
  mock(async (_url: string, _init: RequestInit) => Response.json(data, { status }));
const model = (content: string) =>
  mock(async (_options: AIRequestOptions): Promise<AIResponse> => ({ content, tokensUsed: 0 }));

function run(
  overrides: {
    raw?: string;
    fetch?: ReturnType<typeof checker>;
    sendAi?: ReturnType<typeof model>;
    allowAiCall?: () => boolean;
  } = {},
) {
  const {
    raw = JSON.stringify(docs),
    fetch = checker({ findings: [finding], implementable: false }),
    sendAi = model(reply),
    allowAiCall = () => true,
  } = overrides;
  return reviewSpec(raw, { fetch, sendAi, allowAiCall });
}

const failed = 'AIへの問い合わせに失敗しました';
const noQuestions = 'AIが確認事項を返しませんでした';
const originalPort = process.env.PORT;

beforeEach(() => chatSend.mockClear());
afterEach(() => {
  if (originalPort === undefined) delete process.env.PORT;
  else process.env.PORT = originalPort;
});

describe('reviewSpec', () => {
  it('merges findings and questions without a degradedReason key', async () => {
    const result = await run();

    expect(result).toEqual({
      status: 200,
      body: { findings: [finding], implementable: false, questions: [question] },
    });
    expect('degradedReason' in (result.body as object)).toBe(false);
  });

  it('posts the re-serialized body to the checker on this server port', async () => {
    process.env.PORT = '4567';
    const fetch = checker({ findings: [] });

    await run({ raw: `  ${JSON.stringify(docs, null, 2)}`, fetch });

    expect(fetch.mock.calls).toEqual([
      [
        'http://127.0.0.1:4567/organization/spec-consistency',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(docs),
        },
      ],
    ]);
  });

  it('defaults the checker address to port 3001', async () => {
    delete process.env.PORT;
    const fetch = checker({ findings: [] });

    await run({ fetch });

    expect(fetch.mock.calls[0]?.[0]).toBe('http://127.0.0.1:3001/organization/spec-consistency');
  });

  it('fails open when the checker answers non-2xx', async () => {
    const result = await run({ fetch: checker({ findings: [finding] }, 422) });

    expect(result.body).toEqual({ findings: [], implementable: true, questions: [question] });
  });

  it('fails open when the checker cannot be reached', async () => {
    const fetch = mock(async (_url: string, _init: RequestInit): Promise<Response> => {
      throw new Error('ECONNREFUSED');
    });

    const result = await run({ fetch });

    expect(result.body).toEqual({ findings: [], implementable: true, questions: [question] });
  });

  it('drops findings that are not a list but keeps the verdict', async () => {
    const result = await run({ fetch: checker({ findings: 'x', implementable: false }) });

    expect(result.body).toMatchObject({ findings: [], implementable: false });
  });

  it('hands the model the documents and the review prompt', async () => {
    const sendAi = model(reply);

    await run({ sendAi });

    expect(sendAi.mock.calls).toEqual([
      [
        {
          provider: 'claude',
          model: undefined,
          messages: [{ role: 'user', content: expectedMessage }],
          systemPrompt: reviewSystemPrompt,
          timeoutMs: undefined,
        },
      ],
    ]);
  });

  it('marks every missing document as (なし)', async () => {
    const sendAi = model(reply);

    await run({ raw: '{}', sendAi });

    expect(sendAi.mock.calls[0]?.[0].messages[0]?.content).toBe(
      '## requirements.md\n(なし)\n\n## design.md\n(なし)\n\n## adr.md\n(なし)',
    );
  });

  it('calls the model with the same arguments as POST /ai/chat', async () => {
    const sendAi = model(reply);
    await run({ sendAi });

    await new Elysia().use(aiChatRoutes).handle(
      new Request('http://localhost/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': 'parity' },
        body: JSON.stringify({ message: expectedMessage, systemPrompt: reviewSystemPrompt }),
      }),
    );

    expect(chatSend).toHaveBeenCalledTimes(1);
    expect(sendAi.mock.calls[0]).toEqual(chatSend.mock.calls[0]!);
  });

  it('reports a failed round when the model call throws, keeping the findings', async () => {
    const sendAi = mock(async (_options: AIRequestOptions): Promise<AIResponse> => {
      throw new Error('CLI failed');
    });

    const result = await run({ sendAi });

    expect(result).toEqual({
      status: 200,
      body: { findings: [finding], implementable: false, questions: [], degradedReason: failed },
    });
  });

  it('does not call the model over the rate limit', async () => {
    const sendAi = model(reply);

    const result = await run({ sendAi, allowAiCall: () => false });

    expect(result.body).toMatchObject({ questions: [], degradedReason: failed });
    expect(sendAi).not.toHaveBeenCalled();
  });

  it('sends a message of exactly 100,000 characters but not one more', async () => {
    const overhead = expectedMessage.length - docs.requirements.length;
    const sized = (length: number) =>
      JSON.stringify({ ...docs, requirements: 'a'.repeat(length - overhead) });
    const atLimit = model(reply);
    const over = model(reply);

    await run({ raw: sized(100_000), sendAi: atLimit });
    const result = await run({ raw: sized(100_001), sendAi: over });

    expect(atLimit).toHaveBeenCalledTimes(1);
    expect(over).not.toHaveBeenCalled();
    expect(result.body).toMatchObject({ degradedReason: failed });
  });

  it.each([['{"questions":[]}'], [''], ['分かりません']])(
    'says no questions came back for the reply %p',
    async (content) => {
      const result = await run({ sendAi: model(content) });

      expect(result.body).toMatchObject({ questions: [], degradedReason: noQuestions });
    },
  );

  it('treats a reply without content as no questions', async () => {
    const sendAi = mock(
      async (_options: AIRequestOptions) => ({ tokensUsed: 0 }) as unknown as AIResponse,
    );

    const result = await run({ sendAi });

    expect(result.body).toMatchObject({ questions: [], degradedReason: noQuestions });
  });

  it.each([['{broken'], ['null'], ['']])('answers 500 for the body %p', async (raw) => {
    const sendAi = model(reply);

    const result = await run({ raw, sendAi });

    expect(result).toEqual({ status: 500, body: { error: 'review failed' } });
    expect(sendAi).not.toHaveBeenCalled();
  });
});
