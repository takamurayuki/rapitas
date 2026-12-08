/**
 * request-timing-loop-lag.test
 *
 * An event-loop stall is one line of its own and never makes a request slow.
 * The clock is hand-driven: a stall is a sample that comes late.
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

const { timeRequest } = await import('./request-timing');
const { createLoopStallMonitor } = await import('./request-timing-loop-lag');

const slowEntries = (): Entry[] =>
  warn.mock.calls.filter(([, message]) => message === 'Slow request').map(([entry]) => entry);

function harness() {
  let at = 0;
  const lines: Array<{ stallMs: number; requestsAfter: number }> = [];
  const monitor = createLoopStallMonitor(
    () => at,
    (stall) => lines.push(stall),
  );
  monitor.sample();

  /** Time passes with the loop free: the sampler keeps firing on schedule. */
  const idle = (ms: number): void => {
    for (let left = ms; left > 0; left -= 200) {
      at += Math.min(200, left);
      monitor.sample();
    }
  };
  return {
    lines,
    monitor,
    idle,
    /** Time passes and nothing runs. */
    pass: (ms: number): void => {
      at += ms;
    },
    /** The loop is held so the next sample is `stallMs` late. */
    hold: (stallMs: number): void => {
      at += stallMs + 200;
    },
    /** One request whose handler awaits for `handlerMs`. */
    request: (handlerMs: number, path = '/tasks/1', method = 'GET') =>
      timeRequest(
        new Request(`http://localhost${path}`, { method }),
        () => {
          idle(handlerMs);
          return new Response('ok');
        },
        { now: () => at, readLag: monitor.observeRequest },
      ),
  };
}

beforeEach(() => warn.mockClear());

describe('boundary table', () => {
  it('table: slow handler without a stall', async () => {
    const h = harness();
    await h.request(1200);
    h.idle(700);
    expect(slowEntries()).toHaveLength(1);
    expect(slowEntries()[0]).toMatchObject({ handlerMs: 1200 });
    expect(h.lines).toEqual([]);
  });

  it('table: fast handler right after a 3000ms stall', async () => {
    const h = harness();
    h.hold(3000);
    await h.request(10);
    h.idle(700);
    expect(slowEntries()).toEqual([]);
    expect(h.lines).toEqual([{ stallMs: 3000, requestsAfter: 1 }]);
  });

  it('table: 900ms handler after a 500ms stall', async () => {
    const h = harness();
    h.hold(500);
    await h.request(900);
    h.idle(700);
    expect(slowEntries()).toEqual([]);
    expect(h.lines).toEqual([{ stallMs: 500, requestsAfter: 1 }]);
  });

  it('table: five requests share one stall line', async () => {
    const h = harness();
    h.hold(3000);
    for (let i = 0; i < 5; i += 1) await h.request(10);
    h.idle(700);
    expect(slowEntries()).toEqual([]);
    expect(h.lines).toEqual([{ stallMs: 3000, requestsAfter: 5 }]);
  });

  it('table: handler threshold is exclusive', async () => {
    const h = harness();
    await h.request(1000, '/t/1000');
    await h.request(1001, '/t/1001');
    h.idle(700);
    expect(slowEntries().map((entry) => entry.path)).toEqual(['/t/1001']);
    expect(h.lines).toEqual([]);
  });
});

describe('stall line', () => {
  it('reports a stall that no request followed', () => {
    const h = harness();
    h.hold(3000);
    h.monitor.sample();
    h.idle(500);
    expect(h.lines).toEqual([]);
    h.idle(200);
    expect(h.lines).toEqual([{ stallMs: 3000, requestsAfter: 0 }]);
  });

  it('ignores lag at the noise floor', () => {
    const h = harness();
    h.hold(50);
    h.monitor.sample();
    h.idle(700);
    expect(h.lines).toEqual([]);
    h.hold(51);
    h.monitor.sample();
    h.idle(700);
    expect(h.lines).toEqual([{ stallMs: 51, requestsAfter: 0 }]);
  });

  it('counts requests up to 500ms inclusive', () => {
    const h = harness();
    h.hold(1000);
    h.monitor.sample();
    h.idle(400);
    h.pass(100);
    h.monitor.observeRequest();
    h.pass(1);
    h.monitor.observeRequest();
    expect(h.lines).toEqual([{ stallMs: 1000, requestsAfter: 1 }]);
  });

  it('one line when a request detects first', () => {
    const h = harness();
    h.hold(3000);
    h.monitor.observeRequest();
    h.monitor.sample();
    h.idle(700);
    expect(h.lines).toEqual([{ stallMs: 3000, requestsAfter: 1 }]);
  });

  it('one line when the timer detects first', () => {
    const h = harness();
    h.hold(3000);
    h.monitor.sample();
    h.monitor.observeRequest();
    h.idle(700);
    expect(h.lines).toEqual([{ stallMs: 3000, requestsAfter: 1 }]);
  });

  it('counts requests for the latest stall only', () => {
    const h = harness();
    h.hold(1000);
    h.monitor.sample();
    h.monitor.observeRequest();
    h.hold(200);
    h.monitor.sample();
    expect(h.lines).toEqual([{ stallMs: 1000, requestsAfter: 1 }]);
    h.monitor.observeRequest();
    h.monitor.observeRequest();
    h.idle(700);
    expect(h.lines).toEqual([
      { stallMs: 1000, requestsAfter: 1 },
      { stallMs: 200, requestsAfter: 2 },
    ]);
  });

  it('frequent requests do not hide lag', () => {
    const h = harness();
    for (let i = 0; i < 3; i += 1) {
      h.pass(100);
      h.monitor.observeRequest();
    }
    h.idle(700);
    expect(h.lines).toEqual([{ stallMs: 100, requestsAfter: 1 }]);
  });

  it('long-running requests are not counted', async () => {
    const h = harness();
    h.hold(3000);
    h.monitor.sample();
    await h.request(0, '/claude-md/review-spec', 'POST');
    h.idle(700);
    expect(h.lines).toEqual([{ stallMs: 3000, requestsAfter: 0 }]);
  });

  it('measures from the first request when no sample has run yet', () => {
    let at = 0;
    const lines: unknown[] = [];
    const monitor = createLoopStallMonitor(
      () => at,
      (stall) => lines.push(stall),
    );
    expect(monitor.observeRequest()).toEqual({ loopLagLast10sMs: 0 });
    at = 3200;
    monitor.sample();
    at = 3901;
    monitor.observeRequest();
    expect(lines[0]).toEqual({ stallMs: 3000, requestsAfter: 0 });
  });

  it('sums the lag of the last 10 s for the slow request record', () => {
    const h = harness();
    h.hold(300);
    h.monitor.sample();
    h.hold(400);
    expect(h.monitor.observeRequest()).toEqual({ loopLagLast10sMs: 700 });
    h.idle(10_200);
    expect(h.monitor.observeRequest()).toEqual({ loopLagLast10sMs: 0 });
  });
});
