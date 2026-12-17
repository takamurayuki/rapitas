/**
 * conflict-resolved.test
 *
 * Task 1975. Scenes A-F of markConflictResolved with injected deps: a return-to-merge-wait record is
 * written once, only when the newest non-skipped record is the conflict filing and GitHub reads
 * neither DIRTY nor UNKNOWN.
 */
import { describe, expect, mock, test } from 'bun:test';
import { markConflictResolved, type ConflictResolvedDeps } from './conflict-resolved';

type Task = { workflowStatus: string | null; haltReason: string | null } | null;

function make(over: {
  task?: Task;
  latest?: { cause: string } | null;
  mergeState?: string | null;
  head?: string | null;
  dbFails?: boolean;
}) {
  const record = mock(async (..._a: unknown[]) => {});
  const where: unknown[] = [];
  const deps: ConflictResolvedDeps = {
    db: {
      task: {
        findUnique: async () => {
          if (over.dbFails) throw new Error('db down');
          return over.task === undefined
            ? { workflowStatus: 'verify_done', haltReason: null }
            : over.task;
        },
      },
      workflowTransition: {
        findFirst: async (q: unknown) => {
          where.push(q);
          return over.latest === undefined ? { cause: 'auto_merge_conflict_filed' } : over.latest;
        },
      },
    },
    readMergeState: async () => (over.mergeState === undefined ? 'CLEAN' : over.mergeState),
    readHeadSha: async () => (over.head === undefined ? 'abc123' : over.head),
    recordTransition: record,
  };
  return { deps, record, where };
}
const cand = { taskId: 7, prNumber: 2147, cwd: '/repo' };

describe('markConflictResolved', () => {
  test('scene A writes one return record with prNumber and headSha', async () => {
    const { deps, record } = make({});
    expect(await markConflictResolved(cand, deps)).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    const arg = record.mock.calls[0]![0] as {
      cause: string;
      fromStatus: string;
      toStatus: string;
      metadata: { prNumber: number; headSha: string };
    };
    expect(arg.cause).toBe('verify_awaiting_required_merge');
    expect(arg.fromStatus).toBe('verify_done');
    expect(arg.toStatus).toBe('verify_done');
    expect(arg.metadata).toMatchObject({ prNumber: 2147, headSha: 'abc123' });
  });
  test('scene B dirty writes nothing', async () => {
    const { deps, record } = make({ mergeState: 'DIRTY' });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('scene C unknown merge state writes nothing', async () => {
    const { deps, record } = make({ mergeState: 'UNKNOWN' });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('scene C null merge state writes nothing', async () => {
    const { deps, record } = make({ mergeState: null });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('scene D latest is not a conflict record writes nothing', async () => {
    const { deps, record } = make({ latest: { cause: 'verify_awaiting_required_merge' } });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('task without transitions writes nothing', async () => {
    const { deps, record } = make({ latest: null });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('skips continuing records when finding the latest', async () => {
    const { deps, where } = make({});
    await markConflictResolved(cand, deps);
    const q = where[0] as { where: { NOT: { cause: { in: string[] } } } };
    expect(q.where.NOT.cause.in).toContain('auto_merge_ci_inherited_hold');
  });
  test('ties on createdAt resolve by id', async () => {
    const { deps, where } = make({});
    await markConflictResolved(cand, deps);
    const q = where[0] as { orderBy: unknown };
    expect(q.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });
  test('scene F halted task writes nothing', async () => {
    const { deps, record } = make({ task: { workflowStatus: 'verify_done', haltReason: 'x' } });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('scene F not verify_done writes nothing', async () => {
    const { deps, record } = make({ task: { workflowStatus: 'in_progress', haltReason: null } });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('null head sha skips and retries next tick', async () => {
    const { deps, record } = make({ head: null });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('db failure returns false without throwing', async () => {
    const { deps, record } = make({ dbFails: true });
    expect(await markConflictResolved(cand, deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
  });
  test('github read that throws returns false without throwing', async () => {
    const { deps, record } = make({});
    deps.readMergeState = async () => {
      throw new Error('gh down');
    };
    expect(await markConflictResolved(cand, deps)).toBe(false);
    const second = make({});
    second.deps.readHeadSha = async () => {
      throw new Error('gh down');
    };
    expect(await markConflictResolved(cand, second.deps)).toBe(false);
    expect(record).not.toHaveBeenCalled();
    expect(second.record).not.toHaveBeenCalled();
  });
  test('a failing record write returns false without throwing', async () => {
    const { deps } = make({});
    deps.recordTransition = async () => {
      throw new Error('write failed');
    };
    expect(await markConflictResolved(cand, deps)).toBe(false);
  });
});
