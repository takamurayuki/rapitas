/**
 * RequestTiming
 *
 * Splits one slow request into the wait before it ran, the time in the handler
 * and the time with a database query in flight, and logs it. NOT a metrics
 * store: only requests above the threshold leave a trace.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger } from '../config/logger';
import { isLongRunningRequest } from '../config/server-timeouts';
import { readLoopLag, type LoopLagReading } from './request-timing-loop-lag';

const log = createLogger('request-timing');

/** A request is logged only when its total time is above this. */
export const SLOW_REQUEST_THRESHOLD_MS = 1000;

/** Time sources of one request; replaced in tests. */
export interface RequestClock {
  now: () => number;
  readLag: () => LoopLagReading;
}

const realClock: RequestClock = { now: () => performance.now(), readLag: readLoopLag };

interface DbTally {
  now: () => number;
  dbMs: number;
  dbQueries: number;
  inFlight: number;
  busySince: number;
}

const tallies = new AsyncLocalStorage<DbTally>();

/**
 * Count a database query against the request it runs in, if any.
 *
 * Parallel queries count once: `dbMs` is the time with at least one in flight.
 *
 * @param run - Issues the query / クエリを発行する関数
 * @returns The query's result, unchanged / クエリの結果
 */
export function trackDbQuery<T>(run: () => Promise<T>): Promise<T> {
  const tally = tallies.getStore();
  if (!tally) return run();
  tally.dbQueries += 1;
  if (tally.inFlight++ === 0) tally.busySince = tally.now();
  const settle = (): void => {
    if (--tally.inFlight === 0) tally.dbMs += tally.now() - tally.busySince;
  };
  // NOTE: `run` is called synchronously: a batch $transaction needs the query
  // issued before the hook yields.
  return (async () => {
    try {
      return await run();
    } finally {
      settle();
    }
  })();
}

/** Prisma client extension feeding every operation, raw ones included, to `trackDbQuery`. */
export const requestTimingExtension = {
  name: 'request-timing',
  query: {
    $allOperations({
      args,
      query,
    }: {
      args: unknown;
      query: (args: unknown) => Promise<unknown>;
    }): Promise<unknown> {
      return trackDbQuery(() => query(args));
    },
  },
};

/**
 * Run one request and log it when it was slow.
 *
 * `totalMs` is `waitMs + handlerMs`. `waitMs` is only the time the event loop
 * was held at arrival; a socket queued while the loop is running is not in it.
 * Windows whose answer takes minutes by design are not measured.
 *
 * @param request - The incoming request / 受け付けた要求
 * @param run - Produces the response / 応答を作る処理
 * @param clock - Time sources / 時刻と遅れの取得元
 * @returns The response from `run` / run の応答
 * @throws Whatever `run` throws, after recording it / run の例外をそのまま
 */
export async function timeRequest(
  request: Request,
  run: () => Response | Promise<Response>,
  clock: RequestClock = realClock,
): Promise<Response> {
  if (isLongRunningRequest(request.method, request.url)) return run();

  // Read before anything awaits, or the lag at arrival is no longer visible.
  const { waitMs, loopLagLast10sMs } = clock.readLag();
  const tally: DbTally = { now: clock.now, dbMs: 0, dbQueries: 0, inFlight: 0, busySince: 0 };
  const startedAt = clock.now();
  let status = 500;
  try {
    // NOTE: `await` inside run(): a PrismaPromise starts only when awaited, and
    // returning it would start it outside this context.
    const response = await tallies.run(tally, async () => await run());
    status = response.status;
    return response;
  } finally {
    const endedAt = clock.now();
    const handlerMs = endedAt - startedAt;
    const totalMs = waitMs + handlerMs;
    if (totalMs > SLOW_REQUEST_THRESHOLD_MS) {
      const dbMs = tally.dbMs + (tally.inFlight > 0 ? endedAt - tally.busySince : 0);
      log.warn(
        {
          method: request.method,
          // The query string can carry secrets.
          path: new URL(request.url).pathname,
          status,
          totalMs: Math.round(totalMs),
          waitMs: Math.round(waitMs),
          handlerMs: Math.round(handlerMs),
          dbMs: Math.round(dbMs),
          dbQueries: tally.dbQueries,
          loopLagLast10sMs: Math.round(loopLagLast10sMs),
        },
        'Slow request',
      );
    }
  }
}
