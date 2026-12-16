/**
 * viewpoint-shadow-run tests
 *
 * The seven scenarios of the task plus its boundaries, driven through
 * startViewpointShadow with the model call and the record write replaced.
 * The daily cap is exercised through the real ledger on a faked database.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

type Stored = { actorId?: string; payload: string; createdAt?: Date };
let stored: Stored[] = [];
mock.module('../../../../config/database', () => ({
  prisma: {
    timelineEvent: {
      count: mock(async (q: { where: { actorId: string; createdAt: { gte: Date; lt: Date } } }) => {
        const { actorId, createdAt: range } = q.where;
        return stored.filter(
          (e) =>
            e.actorId === actorId &&
            e.createdAt !== undefined &&
            e.createdAt >= range.gte &&
            e.createdAt < range.lt,
        ).length;
      }),
      create: mock(async (q: { data: Stored }) => {
        stored.push(q.data);
        return { id: stored.length };
      }),
    },
  },
}));
mock.module('../../../workflow/repair-queue-acquire', () => ({
  withReservationTransaction: async (
    db: { timelineEvent: unknown },
    op: (tx: unknown) => unknown,
  ) => op(db),
}));
let sendDelayMs = 0;
let sendError: Error | null = null;
let activeSends = 0;
let maxActiveSends = 0;
let capMs = 10;
/** When set, a send ends only when the test releases it — never by the clock. */
let sendGate: Promise<void> | null = null;
/** Every send started, so a test can wait for the late ones before the next test begins. */
let sends: Array<Promise<unknown>> = [];
mock.module('../../../../utils/ai-client', () => ({
  getAuxAiMode: () => 'cli',
  sendAIMessage: () => {
    const send = (async () => {
      activeSends += 1;
      maxActiveSends = Math.max(maxActiveSends, activeSends);
      try {
        await (sendGate ?? new Promise((r) => setTimeout(r, sendDelayMs)));
        if (sendError) throw sendError;
        return { content: '[]' };
      } finally {
        activeSends -= 1;
      }
    })();
    sends.push(send);
    return send;
  },
}));
mock.module('../juror-call', () => ({ jurorTimeoutMs: () => capMs }));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { startViewpointShadow, flushViewpointShadows, overrideViewpointShadowDeps } =
  await import('./viewpoint-shadow-run');
const { reserveViewpointRun } = await import('./viewpoint-shadow-ledger');
type Args = Parameters<typeof startViewpointShadow>[0];
type Rec = Parameters<
  NonNullable<Parameters<typeof overrideViewpointShadowDeps>[0]>['record'] & {}
>[0];

const MODEL = {
  modelId: 'claude-haiku-5-5',
  provider: 'claude',
  cliRoute: 'claude',
  model: 'm',
} as const;
const CODE = [{ filename: 'services/a.ts', status: 'modified', patch: '+x' }];
const rowsFor = (targets: string[]) =>
  JSON.stringify(
    targets.map((t) => ({ target: t, verdict: 'ok', severity: null, summary: 's', evidence: 'e' })),
  );
const OK_REPLY = rowsFor(['AC1', 'AC2', 'C1']);

function makeArgs(over: Partial<Args> = {}): Args {
  return {
    taskId: 7,
    diff: { files: CODE, diffFingerprint: 'fp1' },
    prompt: 'REVIEW PROMPT',
    inputs: { acceptanceCriteria: ['a', 'b'], constraints: ['c'] },
    current: {
      result: {
        verdict: 'pass',
        severity: 0,
        reasons: [],
        judged: true,
        findings: [{ summary: 'prod', severity: 'minor', gating: false }],
      },
      planned: [],
      asked: [],
      seating: {
        mode: 'x',
        executorModel: null,
        executorVerified: false,
        seats: [],
        shortfalls: [],
        unavailable: [],
      },
    } as unknown as Args['current'],
    ...over,
  };
}

let events: string[] = [];
let records: Rec[] = [];
let askImpl: (prompt: string, call: number) => Promise<string>;
let asked = 0;
let aux = 'cli';
let safe = true;
let model: typeof MODEL | null = MODEL;
let reserveImpl: () => Promise<boolean>;

beforeEach(() => {
  events = [];
  records = [];
  asked = 0;
  aux = 'cli';
  safe = true;
  model = MODEL;
  reserveImpl = async () => true;
  askImpl = async () => OK_REPLY;
  overrideViewpointShadowDeps({
    auxMode: () => aux,
    isSafe: async () => safe,
    resolveModel: async () => model,
    reserve: () => reserveImpl(),
    ask: async (_m, prompt) => {
      const n = ++asked;
      events.push(`start${n}`);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await askImpl(prompt, n);
      } finally {
        events.push(`end${n}`);
      }
    },
    record: async (r) => {
      records.push(r);
    },
  });
});
afterEach(() => overrideViewpointShadowDeps(null));

async function run(args = makeArgs()) {
  startViewpointShadow(args);
  await flushViewpointShadows();
}

describe('scenario 1: conditions met', () => {
  test('asks three seats one at a time, records three, leaves the production result untouched', async () => {
    const args = makeArgs();
    const before = structuredClone(args.current);
    await run(args);
    expect(events).toEqual(['start1', 'end1', 'start2', 'end2', 'start3', 'end3']);
    expect(records.map((r) => [r.seat, r.outcome, r.model])).toEqual([
      ['logic', 'complete', 'claude-haiku-5-5'],
      ['tests', 'complete', 'claude-haiku-5-5'],
      ['failure', 'complete', 'claude-haiku-5-5'],
    ]);
    expect(args.current).toEqual(before);
    expect(records[0]!.productionFindings).toEqual(before.result.findings as never);
    expect(records[0]!.diffFingerprint).toBe('fp1');
    expect(records[0]!.juryRunId).toBeNull();
    expect(typeof records[0]!.reviewedAt).toBe('string');
  });

  test('each seat gets its own viewpoint after the same production prompt', async () => {
    const prompts: string[] = [];
    askImpl = async (p) => (prompts.push(p), OK_REPLY);
    await run();
    expect(prompts.every((p) => p.startsWith('REVIEW PROMPT'))).toBe(true);
    expect(prompts[0]).toContain('logic_error');
    expect(prompts[1]).toContain('missing_test');
    expect(prompts[2]).toContain('concurrency');
  });
});

describe('scenario 2: incomplete reply', () => {
  test('marks that seat incomplete and the other seats continue', async () => {
    askImpl = async (_p, n) => (n === 2 ? rowsFor(['AC1']) : OK_REPLY);
    await run();
    expect(records.map((r) => r.outcome)).toEqual(['complete', 'incomplete', 'complete']);
    expect(asked).toBe(3);
  });
});

describe('scenario 3: exception or timeout', () => {
  test('isolates seat failure', async () => {
    askImpl = async (_p, n) => {
      if (n === 1) throw new Error('timeout');
      if (n === 2) throw new Error('boom');
      return OK_REPLY;
    };
    expect(() => startViewpointShadow(makeArgs())).not.toThrow();
    await flushViewpointShadows();
    expect(records.map((r) => [r.outcome, r.reason])).toEqual([
      ['failed', 'timeout'],
      ['failed', 'Error'],
      ['complete', null],
    ]);
  });

  test('an unsafe reply is not stored as rows', async () => {
    let call = 0;
    overrideViewpointShadowDeps({
      auxMode: () => 'cli',
      isSafe: async (_f, text) => (text === OK_REPLY ? ++call !== 2 : true),
      resolveModel: async () => MODEL,
      reserve: async () => true,
      ask: async () => OK_REPLY,
      record: async (r) => void records.push(r),
    });
    await run();
    expect(records.map((r) => [r.outcome, r.reason, r.rows.length])).toEqual([
      ['complete', null, 3],
      ['failed', 'unsafe-response', 0],
      ['complete', null, 3],
    ]);
  });
});

describe('scenarios 4-7: nothing is asked, one skipped record', () => {
  const expectSkipped = (reason: string) => {
    expect(asked).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ seat: 'all', outcome: 'skipped', reason, model: null });
  };

  test('protected diff', async () => {
    await run(
      makeArgs({
        diff: {
          files: [
            { filename: 'services/agents/verification/x.ts', status: 'modified', patch: '+x' },
          ],
          diffFingerprint: 'fp1',
        },
      }),
    );
    expectSkipped('protected-diff');
  });

  test('isSafeToSend false', async () => {
    safe = false;
    await run();
    expectSkipped('unsafe-input');
  });

  test('daily cap reached', async () => {
    reserveImpl = async () => false;
    await run();
    expectSkipped('daily-cap');
  });

  test('no lightest-tier model', async () => {
    model = null;
    await run();
    expectSkipped('no-economy-model');
  });
});

describe('the real model call', () => {
  // The default ask goes through the real timer; only sendAIMessage is replaced.
  const useRealAsk = () =>
    overrideViewpointShadowDeps({
      auxMode: () => 'cli',
      isSafe: async () => true,
      resolveModel: async () => MODEL,
      reserve: async () => true,
      record: async (r) => void records.push(r),
    });
  beforeEach(() => {
    activeSends = 0;
    maxActiveSends = 0;
    sendError = null;
    capMs = 10;
    sendGate = null;
    sends = [];
    useRealAsk();
  });
  // The module keeps the last call until it ends; a late one must not reach the next test.
  afterEach(async () => {
    await Promise.allSettled(sends);
    await new Promise((r) => setTimeout(r, 0));
  });

  // NOTE: The late call is held by a gate, not a delay. With an 80ms delay against three 10ms
  // caps, a slow runner let the call end before the third seat and the test failed (PR #2139).
  test('a timed-out call never overlaps the next seat', async () => {
    let release = () => {};
    sendGate = new Promise<void>((r) => (release = r));
    try {
      await run();
      expect(maxActiveSends).toBe(1);
      expect(records.map((r) => [r.seat, r.outcome, r.reason])).toEqual([
        ['logic', 'failed', 'timeout'],
        ['tests', 'failed', 'previous-call-still-running'],
        ['failure', 'failed', 'previous-call-still-running'],
      ]);
    } finally {
      // Released on failure too: afterEach waits for every send.
      release();
    }
  });

  test('the next seat runs once the late call has ended within one more cap', async () => {
    // The call must end between one cap and two: 50ms of slack on each side.
    capMs = 100;
    sendDelayMs = 150;
    await run();
    expect(maxActiveSends).toBe(1);
    expect(records[0]).toMatchObject({ outcome: 'failed', reason: 'timeout' });
    expect(records[1]).toMatchObject({ outcome: 'failed', reason: 'timeout' }); // asked, not refused
  });

  test('an error message from the call is not stored', async () => {
    sendDelayMs = 0;
    sendError = new Error('CLI stderr: SYNTHETIC_PRIVATE_SENTINEL');
    await run();
    expect(JSON.stringify(records)).not.toContain('SYNTHETIC_PRIVATE_SENTINEL');
    expect(records.map((r) => r.reason)).toEqual(['Error', 'Error', 'Error']);
  });
});

describe('boundaries', () => {
  test('skips when there are no targets', async () => {
    await run(makeArgs({ inputs: { acceptanceCriteria: [], constraints: [] } }));
    expect(asked).toBe(0);
    expect(records[0]).toMatchObject({ outcome: 'skipped', reason: 'no-targets' });
  });

  test('records empty fingerprint', async () => {
    await run(makeArgs({ diff: { files: CODE, diffFingerprint: null } }));
    expect(records).toHaveLength(3);
    expect(records.every((r) => r.diffFingerprint === '' && r.taskId === 7)).toBe(true);
  });

  test('does nothing outside CLI mode', async () => {
    aux = 'api';
    await run();
    expect(asked).toBe(0);
    expect(records).toEqual([]);
  });

  test('serializes concurrent launches', async () => {
    startViewpointShadow(makeArgs({ taskId: 1 }));
    startViewpointShadow(makeArgs({ taskId: 2 }));
    await flushViewpointShadows();
    expect(events).toEqual([
      'start1',
      'end1',
      'start2',
      'end2',
      'start3',
      'end3',
      'start4',
      'end4',
      'start5',
      'end5',
      'start6',
      'end6',
    ]);
    expect(records.map((r) => r.taskId)).toEqual([1, 1, 1, 2, 2, 2]);
  });

  test('a throwing record write does not reach the caller', async () => {
    overrideViewpointShadowDeps({
      auxMode: () => 'cli',
      isSafe: async () => true,
      resolveModel: async () => MODEL,
      reserve: async () => true,
      ask: async () => OK_REPLY,
      record: async () => {
        throw new Error('db down');
      },
    });
    expect(() => startViewpointShadow(makeArgs())).not.toThrow();
    await flushViewpointShadows();
  });
});

describe('daily cap through the real ledger', () => {
  const reserve = () => reserveViewpointRun({ cap: 30, taskId: 7, diffFingerprint: 'fp1' });
  const slots = (n: number, at = new Date()) => {
    stored = Array.from({ length: n }, () => ({
      actorId: 'viewpoint-shadow:reservation',
      payload: '{}',
      createdAt: at,
    }));
  };

  test('runs at cap minus one', async () => {
    slots(29);
    expect(await reserve()).toBe(true);
    expect(stored).toHaveLength(30);
  });

  test('skips at the daily cap', async () => {
    slots(30);
    expect(await reserve()).toBe(false);
    expect(stored).toHaveLength(30);
  });

  test('slots from yesterday do not count today', async () => {
    slots(30, new Date(Date.now() - 36 * 3_600_000));
    expect(await reserve()).toBe(true);
  });

  test('concurrent reservations at cap minus one let exactly one through', async () => {
    slots(29);
    const results = await Promise.all([reserve(), reserve()]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
