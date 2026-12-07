/**
 * session-cost-totals.test
 *
 * AgentSession totals must equal real spend. Execution rows hold the Claude
 * CLI's session-CUMULATIVE cost/tokens, so the old "increment the session by
 * each saved value" counted every resume's history again. The recompute that
 * replaced it must (G2 review items 5–7):
 * - charge a resume under a NEW AgentSession only its increment,
 * - never let a recompute that read an older row set overwrite a newer total,
 * - keep usage recorded outside AgentExecution (AgentAction tokens).
 * Runs against a real SQLite database built from the production init SQL.
 */
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import {
  sessionTotalsFromRows,
  recomputeSessionTotals,
  updateSessionUsage,
  recordSessionActionUsage,
  flushPendingSessionRecomputes,
  pendingSessionRecomputeCount,
  readTotals,
  type SessionTotalsDb,
} from './session-cost-totals';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-session-cost-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const base = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

// Lets a test run a competing write between a recompute's read and its write.
let afterRowsRead: (() => Promise<void>) | undefined;
// Lets a test fail exactly one later execution-row read (a transient DB error).
let failNextExecRead = false;
const db = base.$extends({
  query: {
    agentExecution: {
      async findMany({ args, query }) {
        if (failNextExecRead) {
          failNextExecRead = false;
          throw new Error('transient read failure');
        }
        return query(args);
      },
    },
    agentAction: {
      async findMany({ args, query }) {
        const rows = await query(args);
        const hook = afterRowsRead;
        afterRowsRead = undefined;
        await hook?.();
        return rows;
      },
    },
  },
});
const asDb = () => db as unknown as SessionTotalsDb;
const asActionDb = () => db as unknown as Parameters<typeof recordSessionActionUsage>[0];

afterAll(async () => {
  await base.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const t = (ms: number) => new Date(1_700_000_000_000 + ms);
let configId = 0;

beforeEach(async () => {
  afterRowsRead = undefined;
  failNextExecRead = false;
  await flushPendingSessionRecomputes();
  await base.agentAction.deleteMany();
  await base.agentExecution.deleteMany();
  await base.agentSession.deleteMany();
  await base.developerModeConfig.deleteMany();
  await base.task.deleteMany();
  const task = await base.task.create({ data: { title: 't' } });
  configId = (await base.developerModeConfig.create({ data: { taskId: task.id } })).id;
});

const newSession = async () =>
  (await base.agentSession.create({ data: { configId, lastActivityAt: t(0) } })).id;

const exec = (
  sessionId: number,
  costUsd: number,
  tokensUsed: number,
  claudeSessionId: string | null,
  startedAt: Date,
) =>
  base.agentExecution.create({
    data: {
      sessionId,
      command: 'execute',
      status: 'completed',
      costUsd,
      tokensUsed,
      claudeSessionId,
      startedAt,
    },
  });

const totals = async (id: number) => {
  const s = await base.agentSession.findUniqueOrThrow({ where: { id } });
  return { cost: Number(s.totalCostUsd), tokens: s.totalTokensUsed };
};

describe('sessionTotalsFromRows (pure)', () => {
  test('a resumed CLI session counts its cumulative total once (measured 0.00257 → 0.00456)', () => {
    expect(
      sessionTotalsFromRows([
        { costUsd: 0.00257, tokensUsed: 100, claudeSessionId: 's1', startedAt: t(0) },
        { costUsd: 0.00456, tokensUsed: 180, claudeSessionId: 's1', startedAt: t(1) },
      ]),
    ).toEqual({ totalCostUsd: 0.00456, totalTokensUsed: 180 });
  });

  test('rows of other sessions only set the chain start; extra tokens are added', () => {
    expect(
      sessionTotalsFromRows(
        [
          {
            sessionId: 1,
            costUsd: 0.00257,
            tokensUsed: 100,
            claudeSessionId: 's1',
            startedAt: t(0),
          },
          {
            sessionId: 2,
            costUsd: 0.00456,
            tokensUsed: 180,
            claudeSessionId: 's1',
            startedAt: t(1),
          },
        ],
        { sessionId: 2, extraTokens: 7 },
      ),
    ).toEqual({ totalCostUsd: 0.00199, totalTokensUsed: 87 });
  });

  test('Decimal-like and double-encoded values are coerced', () => {
    const r = sessionTotalsFromRows([
      { costUsd: '"0.5"', tokensUsed: 10, claudeSessionId: null, startedAt: null },
      {
        costUsd: { toString: () => '0.25' },
        tokensUsed: null,
        claudeSessionId: null,
        startedAt: null,
      },
    ]);
    expect(r).toEqual({ totalCostUsd: 0.75, totalTokensUsed: 10 });
  });
});

describe('recomputeSessionTotals (real SQLite)', () => {
  test('writes absolute totals; jury cost rows (no CLI id) are plain spend', async () => {
    const s = await newSession();
    await exec(s, 1.0, 1000, 'c1', t(1));
    await exec(s, 1.5, 1400, 'c1', t(2));
    await exec(s, 0.1, 50, null, t(3));
    expect(await recomputeSessionTotals(asDb(), s)).toBe(true);
    expect(await totals(s)).toEqual({ cost: 1.6, tokens: 1450 });
  });

  test('a resume under a DIFFERENT AgentSession is charged only its increment (item 6)', async () => {
    // Workflow phases each get a new AgentSession but may --resume the same
    // claudeSessionId: 0.00257 in phase 1, cumulative 0.00456 in phase 2.
    const phase1 = await newSession();
    const phase2 = await newSession();
    await exec(phase1, 0.00257, 100, 'cli-1', t(1));
    await exec(phase2, 0.00456, 180, 'cli-1', t(2));
    await recomputeSessionTotals(asDb(), phase1);
    await recomputeSessionTotals(asDb(), phase2);
    expect(await totals(phase1)).toEqual({ cost: 0.00257, tokens: 100 });
    expect(await totals(phase2)).toEqual({ cost: 0.00199, tokens: 80 });
  });

  test('a recompute that read an older row set cannot overwrite a newer total (item 5)', async () => {
    const s = await newSession();
    await exec(s, 1.0, 100, null, t(1));
    // A (execution save) reads rows; before it writes, B (a jury cost record)
    // inserts a row and finishes its own recompute. A then tries to write its
    // older total — the order the review described.
    afterRowsRead = async () => {
      await exec(s, 0.5, 40, null, t(2));
      await recomputeSessionTotals(asDb(), s);
    };
    await recomputeSessionTotals(asDb(), s);
    expect(await totals(s)).toEqual({ cost: 1.5, tokens: 140 });
  });

  test('tokens recorded as AgentAction survive later recomputes (item 7)', async () => {
    const s = await newSession();
    await recordSessionActionUsage(asActionDb(), {
      sessionId: s,
      actionType: 'prompt_optimization',
      taskId: 1,
      tokensUsed: 300,
    });
    expect(await totals(s)).toEqual({ cost: 0, tokens: 300 });
    // A jury cost row lands in this (newest) session and recomputes.
    await exec(s, 0.2, 50, null, t(1));
    await recomputeSessionTotals(asDb(), s);
    expect(await totals(s)).toEqual({ cost: 0.2, tokens: 350 });
  });

  test('ABA: another write restoring lastActivityAt cannot let an older total win (re-review item 1)', async () => {
    // Fixed clock: every `new Date()` in the code under test is t(0), the
    // session's stored stamp — the reviewer's minimal reproduction.
    setSystemTime(t(0));
    try {
      const s = await newSession();
      await exec(s, 1.0, 100, null, t(1));
      // A reads stamp t(0) and the 1-row set. Before A writes: B inserts a
      // row and recomputes (1.5), then an activity update (updateSessionUsage,
      // the same path every execution save takes) writes `new Date()` = t(0)
      // again, restoring the value A compares against.
      afterRowsRead = async () => {
        await exec(s, 0.5, 40, null, t(2));
        await recomputeSessionTotals(asDb(), s);
        await updateSessionUsage(asDb(), s, { incLlmCalls: 1, recompute: false });
      };
      await recomputeSessionTotals(asDb(), s);
      expect(await totals(s)).toEqual({ cost: 1.5, tokens: 140 });
    } finally {
      setSystemTime();
    }
  });

  test('sustained contention never leaves a stale total behind (re-review item 4)', async () => {
    const s = await newSession();
    await exec(s, 1.0, 100, null, t(1));
    // Every read the recompute makes is followed by a competing new row, far
    // longer than its in-line attempts last — and no later save recomputes.
    let competing = 12;
    const compete = async () => {
      if (competing-- <= 0) return;
      await exec(s, 0.1, 10, null, t(100 + competing));
      afterRowsRead = compete;
    };
    afterRowsRead = compete;
    // In-line attempts run out: not verified yet, kept as pending.
    expect(await recomputeSessionTotals(asDb(), s)).toBe(false);
    expect(pendingSessionRecomputeCount()).toBe(1);
    // The recompute itself must guarantee convergence (deferred retry), not
    // rely on a future save that may never come.
    await flushPendingSessionRecomputes();
    expect(pendingSessionRecomputeCount()).toBe(0);
    expect(await totals(s)).toEqual({ cost: 2.2, tokens: 220 });
  });

  test('a failed verification read still leaves a deferred retry (re-re-review P1)', async () => {
    const s = await newSession();
    await exec(s, 1.0, 100, null, t(1));
    // The reviewer's order: A reads the 1-row set; B inserts a row and
    // finishes its recompute (1.5/140); A writes its older 1/100; then only
    // A's verification read fails.
    afterRowsRead = async () => {
      await exec(s, 0.5, 40, null, t(2));
      await recomputeSessionTotals(asDb(), s);
      failNextExecRead = true;
    };
    await expect(recomputeSessionTotals(asDb(), s)).rejects.toThrow('transient read failure');
    expect(await totals(s)).toEqual({ cost: 1, tokens: 100 });
    expect(pendingSessionRecomputeCount()).toBe(1);
    await flushPendingSessionRecomputes();
    expect(pendingSessionRecomputeCount()).toBe(0);
    expect(await totals(s)).toEqual({ cost: 1.5, tokens: 140 });
  });

  test('a missing session is a no-op', async () => {
    expect(await recomputeSessionTotals(asDb(), 999_999)).toBe(false);
  });
});

describe('updateSessionUsage', () => {
  test('keeps the LLM call count as an increment and recomputes cost/tokens', async () => {
    const s = await newSession();
    await exec(s, 2, 20, 'c', t(1));
    await exec(s, 3, 30, 'c', t(2));
    await updateSessionUsage(asDb(), s, { incLlmCalls: 2, recompute: true });
    await updateSessionUsage(asDb(), s, { incLlmCalls: 1, recompute: false });
    const row = await base.agentSession.findUniqueOrThrow({ where: { id: s } });
    expect(row.totalLlmCallCount).toBe(3);
    expect(await totals(s)).toEqual({ cost: 3, tokens: 30 });
  });
});

describe('usage reads that fail or return a non-array', () => {
  type Read = 'own' | 'chain' | 'action';
  const READS: Read[] = ['own', 'chain', 'action'];
  const LABELS: Record<Read, string> = {
    own: 'agentExecution.findMany(own)',
    chain: 'agentExecution.findMany(chain)',
    action: 'agentAction.findMany',
  };
  type ReadError = Error & { sessionId?: number; read?: string; code?: string };

  /** Structural fake; `broken` replaces exactly ONE call (the `nth` of that read). */
  const fakeDb = (
    broken?: { read: Read; nth?: number; result: () => unknown },
    ownRows: unknown[] = [
      { id: 1, costUsd: 1, tokensUsed: 10, claudeSessionId: 'c1', startedAt: t(0) },
    ],
  ) => {
    const calls: Read[] = [];
    const state = { writes: 0 };
    const answer = async (read: Read, rows: unknown[]) => {
      const nth = calls.filter((c) => c === read).length;
      calls.push(read);
      const hit = broken?.read === read && nth === (broken.nth ?? 0);
      return (hit ? await broken.result() : rows) as never;
    };
    const fake: SessionTotalsDb = {
      agentExecution: {
        findMany: ({ where }) =>
          'sessionId' in where ? answer('own', ownRows) : answer('chain', []),
      },
      agentAction: { findMany: () => answer('action', []) },
      agentSession: {
        updateMany: async () => {
          state.writes += 1;
          return { count: 1 };
        },
        update: async () => ({}),
      },
    };
    return { fake, calls, state };
  };

  const caught = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e as ReadError,
    );

  const expectReadError = (err: ReadError | null, read: Read, detail: string) => {
    expect(err?.name).toBe('SessionUsageReadError');
    expect(err?.sessionId).toBe(5);
    expect(err?.read).toBe(LABELS[read]);
    expect(err?.message).toBe(
      `[session-cost] usage read failed: session=5 read=${LABELS[read]}: ${detail}`,
    );
  };

  const drain = async () => {
    await flushPendingSessionRecomputes();
    expect(pendingSessionRecomputeCount()).toBe(0);
  };

  test('empty usage arrays are zero totals, not an error', async () => {
    const none = fakeDb(undefined, []);
    expect(await readTotals(none.fake, 5)).toEqual({ totalCostUsd: 0, totalTokensUsed: 0 });
    // An empty chain / action result next to own rows is just as valid.
    const own = fakeDb();
    expect(await readTotals(own.fake, 5)).toEqual({ totalCostUsd: 1, totalTokensUsed: 10 });
    expect(own.calls).toEqual(READS);
  });

  test('a non-array usage read is one SessionUsageReadError', async () => {
    const values: Array<[unknown, string]> = [
      [undefined, 'undefined'],
      [null, 'null'],
      [{}, 'object'],
      ['rows', 'string'],
    ];
    for (const [i, read] of READS.entries()) {
      for (const [value, type] of values) {
        const { fake, calls } = fakeDb({ read, result: () => value });
        const err = await caught(readTotals(fake, 5));
        expectReadError(err, read, `expected an array, got ${type}`);
        expect(calls).toEqual(READS.slice(0, i + 1));
      }
    }
  });

  test('a session without CLI ids issues no chain read', async () => {
    const { fake, calls } = fakeDb(undefined, [
      { id: 1, costUsd: 1, tokensUsed: 10, claudeSessionId: null, startedAt: t(0) },
    ]);
    await readTotals(fake, 5);
    expect(calls).toEqual(['own', 'action']);
  });

  test('a rejected usage read keeps its original message', async () => {
    for (const [i, read] of READS.entries()) {
      const cause = Object.assign(new Error('トランザクションを開始できません'), { code: 'P2028' });
      const { fake, calls } = fakeDb({ read, result: () => Promise.reject(cause) });
      const err = await caught(readTotals(fake, 5));
      expectReadError(err, read, 'トランザクションを開始できません');
      expect(err?.cause).toBe(cause);
      expect(err?.code).toBe('P2028');
      expect(calls).toEqual(READS.slice(0, i + 1));
    }
  });

  test('a non-Error rejection keeps its text', async () => {
    const { fake } = fakeDb({ read: 'action', result: () => Promise.reject('socket closed') });
    const err = await caught(readTotals(fake, 5));
    expectReadError(err, 'action', 'socket closed');
    expect(err?.cause).toBe('socket closed');
    expect(err?.code).toBeUndefined();
  });

  // Both ways a read can break: a non-array result and a rejection.
  const BREAKAGES = [() => 'rows', () => Promise.reject(new Error('down'))];

  test('a broken first read writes no totals and leaves one retry', async () => {
    for (const read of READS) {
      for (const result of BREAKAGES) {
        const { fake, state } = fakeDb({ read, result });
        const err = await caught(recomputeSessionTotals(fake, 5));
        expect(err?.name).toBe('SessionUsageReadError');
        expect(state.writes).toBe(0);
        expect(pendingSessionRecomputeCount()).toBe(1);
        await drain();
      }
    }
  });

  test('a non-array verification read does not write again', async () => {
    for (const read of READS) {
      for (const result of BREAKAGES) {
        const { fake, state } = fakeDb({ read, nth: 1, result });
        const err = await caught(recomputeSessionTotals(fake, 5));
        expect(err?.name).toBe('SessionUsageReadError');
        expect(state.writes).toBe(1);
        expect(pendingSessionRecomputeCount()).toBe(1);
        await drain();
      }
    }
  });
});
