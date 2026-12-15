/**
 * question-hold-record.test
 *
 * Active / released / expired judgement of the question-hold rows, and the
 * direction each reader fails toward when the read fails (task 1654).
 */
import { describe, test, expect } from 'bun:test';
import {
  QUESTION_HOLD_CAUSES,
  QUESTION_TIMEOUT_STATUS,
  expireQuestionHold,
  hasActiveQuestionHold,
  isExcludedByOperator,
  readLatestQuestionHold,
} from './question-hold-record';

interface Row {
  id: number;
  taskId: number;
  cause: string;
  createdAt: Date;
  metadata: string;
  toStatus?: string;
}

/** In-memory double that honours the `cause in` filter and newest-first order. */
function fakeDb(rows: Row[], opts: { failRead?: boolean; failWrite?: boolean } = {}) {
  const created: Record<string, unknown>[] = [];
  return {
    created,
    workflowTransition: {
      findFirst: async (args: { where: { taskId: number; cause: { in: string[] } } }) => {
        if (opts.failRead) throw new Error('read failed');
        const hit = rows
          .filter((r) => r.taskId === args.where.taskId && args.where.cause.in.includes(r.cause))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);
        return hit[0] ?? null;
      },
      create: async (args: { data: Record<string, unknown> }) => {
        if (opts.failWrite) throw new Error('write failed');
        created.push(args.data);
        return args.data;
      },
    },
  };
}

const held = (id: number, at: number): Row => ({
  id,
  taskId: 1,
  cause: QUESTION_HOLD_CAUSES.held,
  createdAt: new Date(at),
  metadata: JSON.stringify({ pauseTransitionId: 10, reason: 'no_recommendation', themeId: 3 }),
});

describe('readLatestQuestionHold', () => {
  test('parses the metadata of the latest row', async () => {
    const latest = await readLatestQuestionHold(fakeDb([held(5, 1000)]), 1);
    expect(latest?.metadata).toEqual({
      pauseTransitionId: 10,
      reason: 'no_recommendation',
      themeId: 3,
    });
  });

  test('null when the task has no hold rows, or the db has no workflowTransition', async () => {
    expect(await readLatestQuestionHold(fakeDb([]), 1)).toBeNull();
    expect(await readLatestQuestionHold({}, 1)).toBeNull();
  });
});

describe('hasActiveQuestionHold', () => {
  test('true when the latest row is held', async () => {
    expect(await hasActiveQuestionHold(fakeDb([held(5, 1000)]), 1)).toBe(true);
  });

  test('false after a release or an expiry, even with an older held row', async () => {
    for (const cause of [QUESTION_HOLD_CAUSES.released, QUESTION_HOLD_CAUSES.expired]) {
      const rows = [held(5, 1000), { ...held(6, 2000), cause }];
      expect(await hasActiveQuestionHold(fakeDb(rows), 1)).toBe(false);
    }
  });

  test('a re-hold after a release is active again', async () => {
    const rows = [
      held(5, 1000),
      { ...held(6, 2000), cause: QUESTION_HOLD_CAUSES.released },
      held(7, 3000),
    ];
    expect(await hasActiveQuestionHold(fakeDb(rows), 1)).toBe(true);
  });

  test('a read failure answers false', async () => {
    expect(await hasActiveQuestionHold(fakeDb([held(5, 1000)], { failRead: true }), 1)).toBe(false);
  });
});

describe('isExcludedByOperator', () => {
  test('not excluded is never an operator exclusion', async () => {
    expect(await isExcludedByOperator(fakeDb([held(5, 1000)]), 1, false)).toBe(false);
  });

  test('excluded only by an active hold is not an operator exclusion', async () => {
    expect(await isExcludedByOperator(fakeDb([held(5, 1000)]), 1, true)).toBe(false);
  });

  test('excluded without an active hold is an operator exclusion', async () => {
    expect(await isExcludedByOperator(fakeDb([]), 1, true)).toBe(true);
    const expired = [held(5, 1000), { ...held(6, 2000), cause: QUESTION_HOLD_CAUSES.expired }];
    expect(await isExcludedByOperator(fakeDb(expired), 1, true)).toBe(true);
  });

  test('a read failure fails toward the operator', async () => {
    expect(await isExcludedByOperator(fakeDb([held(5, 1000)], { failRead: true }), 1, true)).toBe(
      true,
    );
  });
});

describe('expireQuestionHold', () => {
  test('writes one expiry row with the sentinel status when a hold is active', async () => {
    const db = fakeDb([held(5, 1000)]);
    expect(await expireQuestionHold(db, 1, 'operator_patch')).toBe(true);
    expect(db.created).toHaveLength(1);
    expect(db.created[0]).toMatchObject({
      taskId: 1,
      cause: QUESTION_HOLD_CAUSES.expired,
      toStatus: QUESTION_TIMEOUT_STATUS,
      fromStatus: 'awaiting_question',
    });
    expect(JSON.parse(db.created[0].metadata as string)).toEqual({
      holdTransitionId: 5,
      by: 'operator_patch',
    });
  });

  test('no-op without an active hold', async () => {
    const db = fakeDb([held(5, 1000), { ...held(6, 2000), cause: QUESTION_HOLD_CAUSES.released }]);
    expect(await expireQuestionHold(db, 1, 'operator_patch')).toBe(false);
    expect(db.created).toHaveLength(0);
  });

  test('throws on a read or write failure so the caller can abort', async () => {
    await expect(
      expireQuestionHold(fakeDb([held(5, 1000)], { failRead: true }), 1, 'x'),
    ).rejects.toThrow('read failed');
    await expect(
      expireQuestionHold(fakeDb([held(5, 1000)], { failWrite: true }), 1, 'x'),
    ).rejects.toThrow('write failed');
  });
});
