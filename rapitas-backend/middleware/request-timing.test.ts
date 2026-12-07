/**
 * request-timing.test
 *
 * A slow request is logged with its wait, handler and database time; a fast one
 * is not. The stall cases block the event loop for real.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

type Entry = Record<string, unknown>;
const warn = mock((_entry: Entry, _message: string) => {});
const logger = { info: () => {}, warn, error: () => {}, debug: () => {} };
mock.module('../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));

const { SLOW_REQUEST_THRESHOLD_MS, timeRequest, trackDbQuery } = await import('./request-timing');
const { wrapAppWithWorkspaceScope } = await import('../services/tenancy/workspace-request-wrapper');

const slowEntries = (): Entry[] =>
  warn.mock.calls.filter(([, message]) => message === 'Slow request').map(([entry]) => entry);

const get = (path = '/tasks/1') => new Request(`http://localhost${path}`);

/** A hand-driven clock with no event-loop lag. */
function fakeClock() {
  let at = 0;
  return {
    now: () => at,
    readLag: () => ({ waitMs: 0, loopLagLast10sMs: 0 }),
    advance: (ms: number) => {
      at += ms;
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Hold the event loop, so no timer or request can run. */
function stall(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy wait on purpose
  }
}

beforeEach(() => warn.mockClear());

describe('slow request record', () => {
  it('records zero database time for a request without queries', async () => {
    const clock = fakeClock();
    await timeRequest(
      get(),
      () => {
        clock.advance(1500);
        return new Response('ok', { status: 201 });
      },
      clock,
    );
    expect(slowEntries()).toEqual([
      {
        method: 'GET',
        path: '/tasks/1',
        status: 201,
        totalMs: 1500,
        waitMs: 0,
        handlerMs: 1500,
        dbMs: 0,
        dbQueries: 0,
        loopLagLast10sMs: 0,
      },
    ]);
  });

  it('logs only above the threshold', async () => {
    expect(SLOW_REQUEST_THRESHOLD_MS).toBe(1000);
    for (const ms of [0, 1000, 1001]) {
      const clock = fakeClock();
      await timeRequest(
        get(`/t/${ms}`),
        () => {
          clock.advance(ms);
          return new Response('ok');
        },
        clock,
      );
    }
    expect(slowEntries().map((entry) => entry.path)).toEqual(['/t/1001']);
  });

  it('counts the wait before the handler towards the total', async () => {
    const clock = { ...fakeClock(), readLag: () => ({ waitMs: 1200, loopLagLast10sMs: 3000 }) };
    await timeRequest(get(), () => new Response('ok'), clock);
    expect(slowEntries()[0]).toMatchObject({
      totalMs: 1200,
      waitMs: 1200,
      handlerMs: 0,
      loopLagLast10sMs: 3000,
    });
  });

  it('keeps database time per request and counts overlap once', async () => {
    const clock = fakeClock();
    const [q1, q2, q3] = [deferred(), deferred(), deferred()];
    const [endA, endB] = [deferred(), deferred()];
    const a = timeRequest(
      get('/a'),
      async () => {
        await Promise.all([trackDbQuery(() => q1.promise), trackDbQuery(() => q2.promise)]);
        await endA.promise;
        return new Response('a');
      },
      clock,
    );
    const b = timeRequest(
      get('/b'),
      async () => {
        await trackDbQuery(() => q3.promise);
        await endB.promise;
        return new Response('b');
      },
      clock,
    );
    clock.advance(300);
    q3.resolve();
    await Bun.sleep(1);
    clock.advance(300);
    q1.resolve();
    q2.resolve();
    await Bun.sleep(1);
    clock.advance(900);
    endA.resolve();
    endB.resolve();
    await Promise.all([a, b]);

    const byPath = Object.fromEntries(slowEntries().map((entry) => [entry.path, entry]));
    expect(byPath['/a']).toMatchObject({ dbMs: 600, dbQueries: 2 });
    expect(byPath['/b']).toMatchObject({ dbMs: 300, dbQueries: 1 });
  });

  it('counts a query still running when the response is sent, up to that point', async () => {
    const clock = fakeClock();
    const query = deferred();
    await timeRequest(
      get(),
      () => {
        void trackDbQuery(() => query.promise);
        clock.advance(1100);
        return new Response('ok');
      },
      clock,
    );
    expect(slowEntries()[0]).toMatchObject({ dbMs: 1100, dbQueries: 1 });
    query.resolve();
  });

  it('passes a query through outside a request', async () => {
    expect(await trackDbQuery(() => Promise.resolve(42))).toBe(42);
    await expect(trackDbQuery(() => Promise.reject(new Error('db down')))).rejects.toThrow(
      'db down',
    );
    expect(slowEntries()).toEqual([]);
  });

  it('records and rethrows when the handler fails', async () => {
    const clock = fakeClock();
    const failure = new Error('boom');
    const run = timeRequest(
      get(),
      async () => {
        await trackDbQuery(async () => {
          clock.advance(1100);
          throw failure;
        });
        return new Response('unreachable');
      },
      clock,
    );
    await expect(run).rejects.toBe(failure);
    expect(slowEntries()[0]).toMatchObject({ status: 500, dbMs: 1100, dbQueries: 1 });
  });

  it('never logs the query string', async () => {
    const clock = fakeClock();
    await timeRequest(
      get('/search?token=aaaa&q=%E7%A7%98%E5%AF%86#frag'),
      () => {
        clock.advance(1500);
        return new Response('ok');
      },
      clock,
    );
    expect(slowEntries()[0].path).toBe('/search');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('aaaa');
  });

  it('skips long-running requests', async () => {
    const clock = fakeClock();
    const request = new Request('http://localhost/claude-md/review-spec', { method: 'POST' });
    await timeRequest(
      request,
      () => {
        clock.advance(60_000);
        return new Response('ok');
      },
      clock,
    );
    expect(slowEntries()).toEqual([]);
  });
});

describe('wait measured from real event-loop stalls', () => {
  /** Start the sampler with one fast request, then let it take samples. */
  async function warmUp(): Promise<void> {
    await timeRequest(get('/warm'), () => new Response('ok'));
    await Bun.sleep(450);
    warn.mockClear();
  }

  it('records a request that runs before the lag timer after a real stall', async () => {
    await warmUp();
    stall(1300);
    await timeRequest(get('/before'), () => new Response('ok'));
    expect(slowEntries()).toHaveLength(1);
    expect(slowEntries()[0].waitMs as number).toBeGreaterThanOrEqual(1000);
  }, 10_000);

  it('records a request that runs after the lag timer after a real stall', async () => {
    await warmUp();
    stall(1300);
    // The overdue sample runs first and absorbs the lag.
    await Bun.sleep(20);
    await timeRequest(get('/after'), () => new Response('ok'));
    expect(slowEntries()).toHaveLength(1);
    expect(slowEntries()[0].waitMs as number).toBeGreaterThanOrEqual(1000);
    expect(slowEntries()[0].loopLagLast10sMs as number).toBeGreaterThanOrEqual(1000);
  }, 10_000);
});

describe('production entry', () => {
  it('logs a slow request that goes through the listening front door', async () => {
    const listener = wrapAppWithWorkspaceScope({
      fetch: async () => {
        await trackDbQuery(() => Bun.sleep(1100));
        return new Response('late');
      },
    }).listen({ port: 0, hostname: '127.0.0.1' });
    try {
      const response = await fetch(`http://127.0.0.1:${listener.server!.port}/health?x=1`);
      expect(await response.text()).toBe('late');
    } finally {
      await listener.stop(true);
    }
    expect(slowEntries()).toHaveLength(1);
    const [entry] = slowEntries();
    expect(entry).toMatchObject({ method: 'GET', path: '/health', status: 200, dbQueries: 1 });
    expect(entry.handlerMs as number).toBeGreaterThanOrEqual(1000);
    expect(entry.dbMs as number).toBeGreaterThanOrEqual(1000);
  }, 10_000);
});
