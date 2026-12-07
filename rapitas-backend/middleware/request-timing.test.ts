/**
 * request-timing.test
 *
 * A request whose handler was slow is logged with its handler and database time;
 * a fast one is not. Two stall cases block the event loop for real; the front-door
 * one drives the clock by hand so its line count can be exact.
 */
import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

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

const stallLines = () =>
  warn.mock.calls
    .filter(([, message]) => message === 'Event loop held')
    .map(([entry]) => entry as { stallMs: number; requestsAfter: number });

/** Stall lines that counted a request. */
const countedLines = () => stallLines().filter((line) => line.requestsAfter > 0);

const get = (path = '/tasks/1') => new Request(`http://localhost${path}`);

/** A hand-driven clock with no event-loop lag. */
function fakeClock() {
  let at = 0;
  return {
    now: () => at,
    readLag: () => ({ loopLagLast10sMs: 0 }),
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

  it('does not record a fast handler however much the loop lagged', async () => {
    const clock = { ...fakeClock(), readLag: () => ({ loopLagLast10sMs: 3000 }) };
    await timeRequest(get(), () => new Response('ok'), clock);
    expect(slowEntries()).toEqual([]);
  });

  it('keeps the recent loop lag on a slow record as a reference only', async () => {
    const clock = { ...fakeClock(), readLag: () => ({ loopLagLast10sMs: 3000 }) };
    await timeRequest(
      get(),
      () => {
        clock.advance(1200);
        return new Response('ok');
      },
      clock,
    );
    expect(slowEntries()[0]).toMatchObject({ handlerMs: 1200, loopLagLast10sMs: 3000 });
    expect(slowEntries()[0]).not.toHaveProperty('waitMs');
    expect(slowEntries()[0]).not.toHaveProperty('totalMs');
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

/** Let a line left pending by an earlier request be written (500 ms plus a sample). */
const drainStall = () => Bun.sleep(900);

// NOTE: These two hold the loop for real, so a loaded runner can add holds of its
// own and therefore extra lines. They assert only what such a hold cannot change;
// the exact line count is pinned on a hand-driven clock.
describe('real event-loop stalls', () => {
  /** Start the sampler with one fast request, then let it take samples. */
  async function warmUp(): Promise<void> {
    await timeRequest(get('/warm'), () => new Response('ok'));
    await drainStall();
    warn.mockClear();
  }

  /** Wait for the line that counted the request, not for a fixed time. */
  async function waitForCountedLine(): Promise<void> {
    const deadline = performance.now() + 5000;
    while (countedLines().length === 0 && performance.now() < deadline) await Bun.sleep(50);
  }

  it('keeps a request that runs before the lag timer out of the slow record', async () => {
    await warmUp();
    stall(1300);
    await timeRequest(get('/before'), () => new Response('ok'));
    await waitForCountedLine();
    expect(slowEntries()).toEqual([]);
    expect(countedLines()).toHaveLength(1);
    expect(countedLines()[0].requestsAfter).toBe(1);
    expect(countedLines()[0].stallMs).toBeGreaterThanOrEqual(1000);
  }, 10_000);

  it('keeps a request that runs after the lag timer out of the slow record', async () => {
    await warmUp();
    stall(1300);
    // The overdue sample runs first and detects the stall.
    await Bun.sleep(20);
    await timeRequest(get('/after'), () => new Response('ok'));
    await waitForCountedLine();
    expect(slowEntries()).toEqual([]);
    expect(countedLines()).toHaveLength(1);
    expect(countedLines()[0].requestsAfter).toBe(1);
    expect(stallLines().some((line) => line.stallMs >= 1000)).toBe(true);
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

  it('records a stall as its own line through the listening front door', async () => {
    const listener = wrapAppWithWorkspaceScope({
      fetch: async () => new Response('ok'),
    }).listen({ port: 0, hostname: '127.0.0.1' });
    const url = `http://127.0.0.1:${listener.server!.port}/health`;
    try {
      await (await fetch(url)).text();
      // Only the clock is controlled; listener, wrapper, sampler timer and logger
      // are real. A hold of the runner's own then adds no time and no line.
      let at = performance.now();
      const clock = spyOn(performance, 'now').mockImplementation(() => at);
      // Small steps, so the real sampler always runs before 250 ms pile up.
      const pass = async (ms: number) => {
        for (let left = ms; left > 0; left -= 50) {
          at += 50;
          await Bun.sleep(100);
        }
      };
      try {
        await pass(700);
        warn.mockClear();
        at += 3200;
        await (await fetch(url)).text();
        await pass(700);
      } finally {
        clock.mockRestore();
      }
    } finally {
      await listener.stop(true);
    }
    expect(slowEntries()).toEqual([]);
    expect(stallLines()).toHaveLength(1);
    expect(stallLines()[0].requestsAfter).toBe(1);
    // 3000 ms, plus up to two steps since the last sample.
    expect(stallLines()[0].stallMs).toBeGreaterThanOrEqual(3000);
    expect(stallLines()[0].stallMs).toBeLessThanOrEqual(3100);
  }, 15_000);
});
