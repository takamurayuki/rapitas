/**
 * local-key.test
 *
 * The memo's local key follows the task's latest transition, but never the watcher's own hold
 * records: those are written by every evaluation and would make the memo expire immediately.
 */
import { describe, expect, mock, test } from 'bun:test';

const findFirst = mock(async (_a: unknown) => ({ id: 41 }));
mock.module('../../../../config/database', () => ({
  prisma: { workflowTransition: { findFirst } },
}));

const { readLocalKey } = await import('../run-candidate');
type Cand = Parameters<typeof readLocalKey>[0];

const cand = { taskId: 8, mode: 'merge', threshold: 2, baseBranch: 'develop' } as Cand;

describe('readLocalKey', () => {
  test('excludes the auto_merge_held transitions the evaluation itself writes', async () => {
    findFirst.mockClear();
    await readLocalKey(cand, new Set(['b', 'a']));
    const arg = findFirst.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(arg.where).toEqual({ taskId: 8, NOT: { cause: 'auto_merge_held' } });
  });

  test('changes with the latest transition id and with the blocking set', async () => {
    const a = await readLocalKey(cand, new Set(['a']));
    findFirst.mockResolvedValueOnce({ id: 42 });
    expect(await readLocalKey(cand, new Set(['a']))).not.toBe(a);
    expect(await readLocalKey(cand, new Set(['a', 'b']))).not.toBe(a);
  });

  test('an unreadable transition table yields null (never memoized)', async () => {
    findFirst.mockRejectedValueOnce(new Error('down'));
    expect(await readLocalKey(cand, new Set())).toBeNull();
  });
});
