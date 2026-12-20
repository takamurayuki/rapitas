/**
 * auto-merge-approval-resume.test
 *
 * Task 1742: an in-app approval does not move the PR head, so the parked
 * (`auto_merge_exhausted`) candidate must be lifted by the approval's own
 * transition, and an exclusion the exhaustion handoff set must not survive it.
 * The transition log is an in-memory table; GitHub is stubbed.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realChecks from './auto-merge-checks';

interface Row {
  taskId: number;
  cause: string;
  metadata: string;
  createdAt: Date;
}

const BASE = Date.parse('2026-12-03T00:00:00Z');
const at = (minute: number) => new Date(BASE + minute * 60_000);
let rows: Row[] = [];
let invalidations: Array<{ createdAt: Date }> = [];
let excluded = false;
let haltReason: string | null = null;
let resumeUnreadable = false;
/** Runs when the handoff records its transition: an approval landing mid-handoff. */
let duringHandoffRecord: () => void = () => {};

const add = (cause: string, minute: number, metadata: Record<string, unknown> = {}) =>
  rows.push({ taskId: 1, cause, metadata: JSON.stringify(metadata), createdAt: at(minute) });

type Where = { cause: string | { in: string[] }; createdAt?: { gt: Date } };
const select = (where: Where) =>
  rows.filter(
    (r) =>
      (typeof where.cause === 'string'
        ? r.cause === where.cause
        : where.cause.in.includes(r.cause)) &&
      (!where.createdAt || r.createdAt > where.createdAt.gt),
  );

const db = {
  workflowTransition: {
    findFirst: async ({ where }: { where: Where }) => {
      if (resumeUnreadable && where.cause === 'auto_merge_approval_resumed') {
        throw new Error('db unavailable');
      }
      return select(where).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
    },
    count: async ({ where }: { where: Where }) => select(where).length,
  },
  task: {
    findUnique: async () => ({
      title: 'plain',
      status: 'in-progress',
      workflowStatus: 'verify_done',
      parentId: null,
      haltReason,
      githubPrId: null,
      autoRunExcluded: excluded,
    }),
    updateMany: async ({
      where,
      data,
    }: {
      where: { autoRunExcluded: boolean };
      data: { autoRunExcluded: boolean };
    }) => {
      if (where.autoRunExcluded !== excluded) return { count: 0 };
      excluded = data.autoRunExcluded;
      return { count: 1 };
    },
  },
  assistantAction: {
    findFirst: async ({ where }: { where: { createdAt: { gte: Date } } }) =>
      invalidations.find((r) => r.createdAt >= where.createdAt.gte) ?? null,
    findMany: async () => [],
  },
  workflowFile: { findFirst: async () => null },
  $transaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => run(db),
};

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../config/database', () => ({ prisma: db }));
mock.module('./transition-recorder', () => ({
  recordTransition: async (input: { cause: string; metadata?: Record<string, unknown> }) => {
    add(input.cause, 100 + rows.length, input.metadata ?? {});
    if (input.cause === 'auto_merge_operator_handoff') duringHandoffRecord();
  },
}));
mock.module('../observability', () => ({ logCycleEvent: () => {} }));
mock.module('./auto-merge-checks', () => ({ ...realChecks, readHeadSha: async () => 'h1' }));

const { decideTerminalState, markExhausted, readExhaustionRecord, resetExhaustedRecheckCooldowns } =
  await import('./auto-merge-exhaustion');
const { clearHandoffExclusion, isParkLifted } = await import('./auto-merge-approval-resume');
const { handOffExhaustedMerge } = await import('./merge-exhausted-handoff');

const client = db as never;
const parked = (minute: number, metadata: Record<string, unknown> = { headSha: 'h1' }) =>
  add('auto_merge_exhausted', minute, metadata);
const resumed = (minute: number) => add('auto_merge_approval_resumed', minute);

beforeEach(() => {
  rows = [];
  invalidations = [];
  excluded = false;
  haltReason = null;
  resumeUnreadable = false;
  duringHandoffRecord = () => {};
  resetExhaustedRecheckCooldowns();
});

describe('a park is lifted by a later approval', () => {
  test('parked, then approved: admitted although the head is unchanged', async () => {
    parked(1, { headSha: 'h1', evidenceAt: at(1).toISOString() });
    expect((await decideTerminalState(1, 9, '/repo')).skip).toBe(true);
    resumed(2);
    expect(await decideTerminalState(1, 9, '/repo')).toEqual({ skip: false });
    expect((await readExhaustionRecord(client, 1)).exhausted).toBe(false);
  });

  test('an older park row without evidenceAt is compared by its own time', async () => {
    parked(1);
    resumed(2);
    expect(await decideTerminalState(1, 9, '/repo')).toEqual({ skip: false });
  });

  test('a park written after the approval from evidence read before it stays lifted', async () => {
    resumed(2);
    parked(3, { headSha: 'h1', evidenceAt: at(1).toISOString() });
    expect(await decideTerminalState(1, 9, '/repo')).toEqual({ skip: false });
    expect((await readExhaustionRecord(client, 1)).exhausted).toBe(false);
  });

  test('a park from evidence at or after the approval holds', async () => {
    resumed(2);
    parked(3, { headSha: 'h1', evidenceAt: at(2).toISOString() });
    expect((await decideTerminalState(1, 9, '/repo')).kind).toBe('exhausted');
    expect((await readExhaustionRecord(client, 1)).exhausted).toBe(true);
  });

  test('an unreadable approval record keeps the park', async () => {
    parked(1);
    resumed(2);
    resumeUnreadable = true;
    expect((await decideTerminalState(1, 9, '/repo')).kind).toBe('exhausted');
    expect((await readExhaustionRecord(client, 1)).exhausted).toBe(true);
  });

  test('a merged task is never reopened by an approval', async () => {
    add('auto_merged', 1);
    resumed(2);
    expect(await decideTerminalState(1, 9, '/repo')).toEqual({ skip: true, kind: 'merged' });
  });

  test('isParkLifted: no approval, or a park with no usable time, lifts nothing', () => {
    expect(isParkLifted(null, { metadata: null, createdAt: at(1) })).toBe(false);
    expect(isParkLifted(at(2), { metadata: null })).toBe(false);
    expect(isParkLifted(at(2), { metadata: '{broken', createdAt: at(1) })).toBe(true);
  });
});

describe('the all-time block budget restarts at the approval', () => {
  test('earlier blocks do not count; twelve new ones park again', async () => {
    for (let i = 0; i < 12; i++) add('auto_merge_blocked', i);
    resumed(20);
    expect(await decideTerminalState(1, 9, '/repo')).toEqual({ skip: false });
    for (let i = 0; i < 11; i++) add('auto_merge_blocked', 21 + i);
    expect(await decideTerminalState(1, 9, '/repo')).toEqual({ skip: false });
    add('auto_merge_blocked', 40);
    expect((await decideTerminalState(1, 9, '/repo')).kind).toBe('exhausted_now');
  });

  test('the park records when its evidence was read', async () => {
    await markExhausted(1, 9, '/repo', 'reason', at(5));
    expect(JSON.parse(rows.at(-1)!.metadata).evidenceAt).toBe(at(5).toISOString());
    await markExhausted(1, 9, '/repo', 'reason');
    expect(Date.parse(JSON.parse(rows.at(-1)!.metadata).evidenceAt)).not.toBeNaN();
  });
});

describe('the exhaustion handoff’s exclusion', () => {
  const handedOff = () => {
    add('auto_merge_operator_handoff', 5);
    excluded = true;
  };

  test('is cleared when the handoff set it', async () => {
    handedOff();
    expect(await clearHandoffExclusion(client, 1)).toBe(true);
    expect(excluded).toBe(false);
  });

  test.each([5, 6])('stays when a person set the flag at minute %d', async (minute) => {
    handedOff();
    invalidations = [{ createdAt: at(minute) }];
    expect(await clearHandoffExclusion(client, 1)).toBe(false);
    expect(excluded).toBe(true);
  });

  test('stays without a handoff, or while another decision is pending', async () => {
    excluded = true;
    expect(await clearHandoffExclusion(client, 1)).toBe(false);
    add('auto_merge_operator_handoff', 5);
    haltReason = 'budget_cost_exceeded';
    expect(await clearHandoffExclusion(client, 1)).toBe(false);
    expect(excluded).toBe(true);
  });

  test('an approval landing during the handoff takes the exclusion back', async () => {
    parked(1);
    duringHandoffRecord = () => resumed(200);
    expect(await handOffExhaustedMerge(client, 1, 1)).toBe(false);
    expect(excluded).toBe(false);
  });

  test('a handoff with no approval keeps its exclusion', async () => {
    parked(1);
    expect(await handOffExhaustedMerge(client, 1, 1)).toBe(true);
    expect(excluded).toBe(true);
  });

  test('an unreadable re-check keeps the exclusion', async () => {
    parked(1);
    duringHandoffRecord = () => {
      resumed(200);
      resumeUnreadable = true;
    };
    expect(await handOffExhaustedMerge(client, 1, 1)).toBe(true);
    expect(excluded).toBe(true);
  });
});
