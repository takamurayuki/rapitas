/**
 * workspace-request-wrapper.test
 *
 * Pins that the front door lifts Bun's per-request idle timeout for the one
 * long-running window, and for nothing else.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { GENERATE_CLAUDE_MD_PATH } from '../../config/server-timeouts';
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
    expect(await timeoutCallsFor('POST', GENERATE_CLAUDE_MD_PATH)).toEqual([
      { method: 'POST', path: GENERATE_CLAUDE_MD_PATH, seconds: 0 },
    ]);
  });

  it.each([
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
});
