/**
 * claude-md-routes.test
 *
 * Pins the HTTP contract of the review-spec and setup-theme windows: Elysia's
 * own parsing must not replace the 400/500 shapes carried over from Next.js.
 */
import { describe, expect, it, mock } from 'bun:test';
import { Elysia } from 'elysia';
import { errorHandler } from '../../../middleware/error-handler';
import { createReviewSpecRoutes } from './review-spec.routes';
import { createSetupThemeRoutes } from './setup-theme.routes';
import { aiDomainRoutes } from '..';

const finding = { code: 'F1', severity: 'warning', message: 'm' };
const reviewFetch = mock(async (_url: string, _init: RequestInit) =>
  Response.json({ findings: [finding], implementable: true }),
);
const setupFetch = mock(async (_url: string, _init: RequestInit) =>
  Response.json({ message: 'だめ', code: 'category_required' }, { status: 400 }),
);

const app = new Elysia()
  .use(errorHandler)
  .use(
    createReviewSpecRoutes({
      fetch: reviewFetch,
      sendAi: async () => ({ content: '{"questions":[]}', tokensUsed: 0 }),
      allowAiCall: () => true,
    }),
  )
  .use(createSetupThemeRoutes({ fetch: setupFetch }));

async function post(path: string, body: BodyInit, headers?: Record<string, string>) {
  const response = await app.handle(
    new Request(`http://localhost${path}`, { method: 'POST', headers, body }),
  );
  return { status: response.status, json: await response.json() };
}
const json = { 'Content-Type': 'application/json' };
const reviewed = {
  findings: [finding],
  implementable: true,
  questions: [],
  degradedReason: 'AIが確認事項を返しませんでした',
};

describe('POST /claude-md/review-spec', () => {
  it('answers the review result', async () => {
    const result = await post('/claude-md/review-spec', '{"design":"d"}', json);

    expect(result).toEqual({ status: 200, json: reviewed });
  });

  it('reads a body sent without a Content-Type header', async () => {
    const result = await post('/claude-md/review-spec', new TextEncoder().encode('{"design":"d"}'));

    expect(result).toEqual({ status: 200, json: reviewed });
  });

  it.each([['{broken'], ['null'], ['']])('answers 500 for the body %p', async (body) => {
    const result = await post('/claude-md/review-spec', body, json);

    expect(result).toEqual({ status: 500, json: { error: 'review failed' } });
  });
});

describe('POST /claude-md/setup-theme', () => {
  it('answers 400 for missing fields', async () => {
    const result = await post('/claude-md/setup-theme', '{}', json);

    expect(result).toEqual({
      status: 400,
      json: { success: false, error: 'アプリ名とCLAUDE.mdの内容は必須です' },
    });
  });

  it('passes the backend status and code through', async () => {
    const result = await post('/claude-md/setup-theme', '{"appName":"a","claudeMd":"c"}', json);

    expect(result).toEqual({
      status: 400,
      json: { success: false, error: 'だめ', code: 'category_required' },
    });
  });

  it('answers 500 for invalid JSON instead of a validation error', async () => {
    const result = await post('/claude-md/setup-theme', '{broken', json);

    expect(result.status).toBe(500);
    expect(result.json.success).toBe(false);
  });
});

describe('registration', () => {
  it.each([['/claude-md/review-spec'], ['/claude-md/setup-theme']])(
    'mounts %s once through the ai domain barrel',
    (path) => {
      const posts = aiDomainRoutes.routes.filter((r) => r.method === 'POST' && r.path === path);

      expect(posts).toHaveLength(1);
    },
  );
});
