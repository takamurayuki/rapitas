/**
 * workspace-request-wrapper.test
 *
 * Pins that the front door lifts Bun's per-request idle timeout for the
 * long-running windows, and for nothing else.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { GENERATE_CLAUDE_MD_PATH, REVIEW_SPEC_PATH } from '../../config/server-timeouts';
import { createReviewSpecRoutes } from '../../routes/ai/claude-md/review-spec.routes';
import { wrapAppWithWorkspaceScope } from './workspace-request-wrapper';

/** Listen behind the front door and record every per-request timeout change. */
async function timeoutCallsFor(method: string, path: string) {
  const listener = wrapAppWithWorkspaceScope({ fetch: () => new Response('ok') }).listen({
    port: 0,
    hostname: '127.0.0.1',
  });
  const server = listener.server!;
  const timeout = spyOn(server, 'timeout');
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      body: method === 'POST' ? '{}' : undefined,
    });
    expect(await response.text()).toBe('ok');
    return timeout.mock.calls.map(([request, seconds]) => ({
      method: request.method,
      path: new URL(request.url).pathname,
      seconds,
    }));
  } finally {
    timeout.mockRestore();
    await listener.stop(true);
  }
}

describe('per-request idle timeout', () => {
  it('is lifted for a POST to the document-package window', async () => {
    // Literal on purpose: the screen posts this path, whatever the constant says.
    expect(GENERATE_CLAUDE_MD_PATH).toBe('/spec-generator/generate-claude-md');
    expect(await timeoutCallsFor('POST', GENERATE_CLAUDE_MD_PATH)).toEqual([
      { method: 'POST', path: GENERATE_CLAUDE_MD_PATH, seconds: 0 },
    ]);
  });

  it('is lifted for a POST to the review-spec window', async () => {
    expect(await timeoutCallsFor('POST', REVIEW_SPEC_PATH)).toEqual([
      { method: 'POST', path: REVIEW_SPEC_PATH, seconds: 0 },
    ]);
  });

  it.each([
    ['GET', REVIEW_SPEC_PATH],
    ['POST', '/claude-md/setup-theme'],
    ['GET', GENERATE_CLAUDE_MD_PATH],
    ['POST', '/ai/chat'],
    ['POST', `${GENERATE_CLAUDE_MD_PATH}/`],
  ])('is left alone for %s %s', async (method, path) => {
    expect(await timeoutCallsFor(method, path)).toEqual([]);
  });
});

// NOTE: Measured on Bun 1.3.13: while a handler is pending, the idle timeout
// cuts a GET or a body-less POST but not a POST carrying a body. Body-less POSTs
// are therefore used, so that removing the exemption turns this test red. The
// screen's own request carries a body; the exemption keeps it safe even if a Bun
// upgrade starts cutting those too.
describe('the exemption on a real socket', () => {
  it('keeps the window open past idleTimeout while another path is cut', async () => {
    const listener = wrapAppWithWorkspaceScope({
      fetch: async () => {
        await Bun.sleep(12_000);
        return new Response('late');
      },
    }).listen({ port: 0, hostname: '127.0.0.1', idleTimeout: 1 });
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${listener.server!.port}${path}`, { method: 'POST' }).then(
        async (response) => `${response.status} ${await response.text()}`,
      );

    try {
      const [target, control] = await Promise.allSettled([
        post(GENERATE_CLAUDE_MD_PATH),
        post('/ai/chat'),
      ]);

      expect(target).toEqual({ status: 'fulfilled', value: '200 late' });
      expect(control.status).toBe('rejected');
    } finally {
      await listener.stop(true);
    }
  }, 40_000);

  it('delivers the findings and degradedReason of a slow review past idleTimeout', async () => {
    const finding = { code: 'F1', severity: 'error', message: 'm' };
    const review = createReviewSpecRoutes({
      fetch: async () => Response.json({ findings: [finding], implementable: false }),
      sendAi: async () => {
        await Bun.sleep(12_000);
        throw new Error('model gave up');
      },
      allowAiCall: () => true,
    });
    // The socket request stays body-less (see the note above), so the documents
    // are attached behind the front door.
    const listener = wrapAppWithWorkspaceScope({
      fetch: async (request) => {
        if (new URL(request.url).pathname === REVIEW_SPEC_PATH) {
          return review.handle(new Request(request.url, { method: 'POST', body: '{}' }));
        }
        await Bun.sleep(12_000);
        return new Response('late');
      },
    }).listen({ port: 0, hostname: '127.0.0.1', idleTimeout: 1 });
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${listener.server!.port}${path}`, { method: 'POST' }).then(
        async (response) => ({ status: response.status, body: await response.text() }),
      );

    try {
      const [target, control] = await Promise.allSettled([post(REVIEW_SPEC_PATH), post('/other')]);

      expect(target.status).toBe('fulfilled');
      const { status, body } = (target as PromiseFulfilledResult<{ status: number; body: string }>)
        .value;
      expect(status).toBe(200);
      expect(JSON.parse(body)).toEqual({
        findings: [finding],
        implementable: false,
        questions: [],
        degradedReason: 'AIへの問い合わせに失敗しました',
      });
      expect(control.status).toBe('rejected');
    } finally {
      await listener.stop(true);
    }
  }, 40_000);
});
