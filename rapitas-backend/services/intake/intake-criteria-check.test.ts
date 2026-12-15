/**
 * intake-criteria-check.test
 *
 * The rule layer before a development task starts (#1561): evidence-backed
 * mistakes are rewritten and recorded, nothing else is touched, and a
 * refused write never stops the start.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = Record<string, unknown>;
let row: Row | null = null;
const taskUpdate = mock(async (_a: unknown) => ({}));
mock.module('../../config', () => ({
  prisma: { task: { findUnique: async () => row, update: taskUpdate } },
  // named-tests pulls in modules that take their logger from config
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => undefined);
mock.module('../workflow/transition-recorder', () => ({ recordTransition }));
let writeResult: Record<string, unknown> = { ok: true, revision: 'rev-after' };
const writeTaskCriteria = mock(
  async (_db: unknown, _input: Record<string, unknown>) => writeResult,
);
mock.module('../task/task-criteria-write', () => ({ writeTaskCriteria }));

const { applyCriteriaRuleFixes, CRITERIA_AUTO_FIXED_CAUSE } =
  await import('./intake-criteria-check');

const task = (over: Row = {}): Row => ({
  id: 7,
  title: 'ログに理由を残す',
  description: '背景',
  workflowStatus: 'draft',
  acceptanceCriteria: '["dev-pull.test.cjs に足したテストが通る"]',
  theme: { isDevelopment: true },
  ...over,
});

beforeEach(() => {
  row = task();
  writeResult = { ok: true, revision: 'rev-after' };
  taskUpdate.mockClear();
  recordTransition.mockClear();
  writeTaskCriteria.mockClear();
});

describe('the rule layer before start', () => {
  it('keeps an unreachable criterion, adds how to check it, and records the fix', async () => {
    row = task({ acceptanceCriteria: '["dev-pull.test.cjs が通る","CI が通る"]' });
    expect(await applyCriteriaRuleFixes(7)).toEqual(['unreachable']);
    const next = writeTaskCriteria.mock.calls[0][1].next as { acceptanceCriteria: string[] };
    expect(next.acceptanceCriteria[0]).toBe('dev-pull.test.cjs が通る');
    expect(next.acceptanceCriteria).toHaveLength(2);
    expect(next.acceptanceCriteria[1]).toStartWith('CI が通る（確かめ方:');
    expect(taskUpdate).not.toHaveBeenCalled();
    expect(recordTransition.mock.calls[0][0].cause).toBe(CRITERIA_AUTO_FIXED_CAUSE);
  });

  // #1724: the names after the first were refused, so no test ran at all.
  it('quotes comma-listed test names and records the rule', async () => {
    const before = 'a.test.ts、b.test.ts が通る';
    const after = '`a.test.ts` / `b.test.ts` が通る';
    row = task({ acceptanceCriteria: JSON.stringify([before]) });
    expect(await applyCriteriaRuleFixes(7)).toEqual(['unquoted_test_names']);
    expect(writeTaskCriteria.mock.calls[0][1].next).toEqual({ acceptanceCriteria: [after] });
    expect(recordTransition.mock.calls[0][0]).toMatchObject({
      cause: CRITERIA_AUTO_FIXED_CAUSE,
      metadata: { changes: [{ rule: 'unquoted_test_names', before, after }] },
    });
  });

  it('touches nothing in a sound spec', async () => {
    expect(await applyCriteriaRuleFixes(7)).toEqual([]);
    expect(writeTaskCriteria).not.toHaveBeenCalled();
  });

  // Trial #1499: the task's deliverable must reach the rule, or a keyword in
  // the title decides alone.
  it('reads the deliverable: a PR task titled 点検 gets no "nothing to change" ending', async () => {
    row = task({ title: '完了条件の点検の試験', deliverable: 'pr' } as Row);
    expect(await applyCriteriaRuleFixes(7)).toEqual([]);
    row = task({ title: '検索の使われ方', deliverable: 'report' } as Row);
    expect(await applyCriteriaRuleFixes(7)).toEqual(['no_unchanged_route']);
  });

  it('leaves a personal task alone', async () => {
    row = task({ acceptanceCriteria: '["CI が通る"]', theme: { isDevelopment: false } });
    expect(await applyCriteriaRuleFixes(7)).toEqual([]);
  });

  it('keeps the criteria as written when the write is refused', async () => {
    row = task({ acceptanceCriteria: '["CI が通る"]' });
    writeResult = { ok: false, reason: 'review_in_progress' };
    expect(await applyCriteriaRuleFixes(7)).toEqual([]);
    expect(taskUpdate).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
  });
});
