/**
 * auto-merge-pending-probe tests
 *
 * The gh read, the conflict-record read and the precedence decision.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';

type Where = { taskId: number; cause: string; createdAt: { gt: Date } };
const rows: Array<{ createdAt: Date }> = [];
let failDb = false;
const findFirst = mock(async (q: { where: Where }) => {
  if (failDb) throw new Error('db down');
  const hits = rows.filter((r) => r.createdAt > q.where.createdAt.gt);
  return hits.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
});
mock.module('../../config/database', () => ({
  prisma: { workflowTransition: { findFirst } },
  ensureDatabaseConnection: async () => {},
}));

const { decidePendingWait, readConflictFiledAt, readPrWaitProbe } =
  await import('./auto-merge-pending-probe');

const NOW = 1_800_000_000_000;

beforeEach(() => {
  rows.length = 0;
  failDb = false;
  findFirst.mockClear();
});

describe('readPrWaitProbe', () => {
  const json = (o: unknown) => async () => JSON.stringify(o);

  it('parses state, merge state, head sha and the newest commit date, in one run', async () => {
    const run = mock(
      json({
        state: 'OPEN',
        mergeStateStatus: 'dirty',
        headRefOid: 'abc',
        commits: [
          { committedDate: '2026-12-08T01:00:00Z' },
          { committedDate: '2026-12-08T02:00:00Z' },
        ],
      }),
    );
    expect(await readPrWaitProbe('/r', 7, run)).toEqual({
      state: 'open',
      mergeState: 'DIRTY', // compares merge state case-insensitively
      headSha: 'abc',
      headCommittedAt: Date.parse('2026-12-08T02:00:00Z'),
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[2]).toContain('headRefOid');
  });

  it('returns nulls for missing fields and an empty commit list', async () => {
    expect(await readPrWaitProbe('/r', 7, json({ commits: [] }))).toEqual({
      state: null,
      mergeState: null,
      headSha: null,
      headCommittedAt: null,
    });
  });

  it('returns null when gh fails or prints garbage', async () => {
    const boom = async () => {
      throw new Error('gh failed');
    };
    expect(await readPrWaitProbe('/r', 7, boom)).toBeNull();
    expect(await readPrWaitProbe('/r', 7, async () => 'not json')).toBeNull();
  });
});

describe('readConflictFiledAt', () => {
  it('ignores conflict records older than the wait start', async () => {
    rows.push({ createdAt: new Date(NOW - 1000) });
    expect(await readConflictFiledAt(5, NOW)).toBeNull();
    expect(findFirst.mock.calls[0]?.[0].where.cause).toBe('auto_merge_conflict_filed');
  });

  it('returns the newest record after the wait start', async () => {
    rows.push({ createdAt: new Date(NOW + 1000) }, { createdAt: new Date(NOW + 5000) });
    expect(await readConflictFiledAt(5, NOW)).toBe(NOW + 5000);
  });

  it('treats a failed conflict lookup as no conflict', async () => {
    failDb = true;
    expect(await readConflictFiledAt(5, NOW)).toBeNull();
  });
});

describe('decidePendingWait', () => {
  it('applies the precedence table on equal timestamps', () => {
    const same = {
      now: NOW,
      since: NOW - 1000,
      headCommittedAt: NOW - 10,
      conflictFiledAt: NOW - 10,
    };
    expect(decidePendingWait({ ...same, mergeState: 'DIRTY' })).toBe('waiting');
    expect(decidePendingWait({ ...same, mergeState: 'CLEAN' })).toBe('waiting');
  });

  it('suppresses nothing for BEHIND/BLOCKED/CLEAN/unknown without a new head', () => {
    for (const mergeState of ['BEHIND', 'BLOCKED', 'CLEAN', null]) {
      expect(
        decidePendingWait({
          now: NOW,
          since: NOW - 5 * 3600_000,
          mergeState,
          headCommittedAt: null,
          conflictFiledAt: NOW - 3600_000,
        }),
      ).toBe('timed_out');
    }
  });

  it('prefers an observed head change over an old commit date', () => {
    const base = {
      now: NOW,
      since: NOW - 5 * 3600_000,
      mergeState: 'BLOCKED',
      headCommittedAt: NOW - 4 * 3600_000,
      conflictFiledAt: null,
    };
    expect(decidePendingWait({ ...base, headChangedAt: NOW - 60_000 })).toBe('waiting');
    expect(decidePendingWait({ ...base, headChangedAt: null })).toBe('timed_out');
    expect(decidePendingWait({ ...base, headChangedAt: NOW + 1 })).toBe('timed_out'); // future
  });
});
