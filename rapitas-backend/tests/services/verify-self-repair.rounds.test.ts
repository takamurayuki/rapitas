/**
 * verify-self-repair rounds tests
 *
 * The fourth bounce after a plan approval asks a person instead of bouncing (task 1953).
 * Every case enters through attemptVerifyRepair; the transition records are injected data.
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import {
  attemptVerifyRepair,
  enqueue,
  escalateBlockedTask,
  mockPrisma,
  recordTransition,
  readWorkflowFile,
  resetRepairMocks,
  writeWorkflowFile,
} from './verify-self-repair.fixture';

// The block write of a stop is a database transaction of its own; only its call is observed here.
const writeBlockedTaskWithReason = mock((..._a: unknown[]) => Promise.resolve({}));
mock.module('../../services/workflow/blocked-task-write', () => ({ writeBlockedTaskWithReason }));

type Row = { id: number; cause: string; createdAt: Date; metadata: string | null };
const T0 = Date.parse('2026-12-16T00:00:00Z');
const row = (id: number, cause: string, reason?: string, at = id): Row => ({
  id,
  cause,
  createdAt: new Date(T0 + at * 60_000),
  metadata: reason === undefined ? null : JSON.stringify({ reason }),
});
const APPROVE = (id: number, at = id) => row(id, 'auto_approve_plan', undefined, at);
// Distinct words per round: the repeated-reason detector ignores digits, so numbered text would read as one reason.
const REASONS = [
  '境界値のテストが無い',
  '二重実行の保護が無い',
  '読み取り失敗の撤退が未確認',
  '行数上限を超えた',
];
const REPAIR = (id: number, n: number) => row(id, 'verify_repair', REASONS[n - 1]);

/** Inject the task's records: the rounds query sees them all, the non-convergence query only bounces. */
function injectRecords(rows: Row[]) {
  mockPrisma.workflowTransition.count.mockResolvedValue(
    rows.filter((r) => r.cause === 'verify_repair').length,
  );
  mockPrisma.workflowTransition.findMany.mockImplementation(((args: {
    where: { cause: string | { in: string[] } };
  }) => {
    const c = args.where.cause;
    const wanted = typeof c === 'string' ? [c] : c.in;
    return Promise.resolve(rows.filter((r) => wanted.includes(r.cause)));
  }) as never);
}
const CURRENT = REASONS[3];
const askRows = () => recordTransition.mock.calls.map((c) => c[0] as { cause: string });

describe('attemptVerifyRepair many-rounds question', () => {
  beforeEach(() => {
    resetRepairMocks();
    // A plan exists (the bounce goes to plan_approved) and the budget is the production 10.
    mockPrisma.workflowFile.findFirst.mockResolvedValue({ id: 7 });
    mockPrisma.userSettings.findFirst.mockResolvedValue({ verifyRepairLimit: 10 });
  });

  test('third repair bounces as before', async () => {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2)]);
    const r = await attemptVerifyRepair(1953, 'in_progress', '三回目の別の指摘', 'v');
    expect(r.bounced).toBe(true);
    expect(r.questionHeld).toBeUndefined();
    expect(enqueue).toHaveBeenCalled();
  });

  test('fourth repair asks and holds', async () => {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2), REPAIR(4, 3)]);
    const r = await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'verify body');
    expect(r).toMatchObject({ bounced: false, stale: true, questionHeld: true });
    expect(enqueue).not.toHaveBeenCalled();
    const park = askRows().find((x) => x.cause === 'verify_rounds_question') as unknown as {
      toStatus: string;
      metadata: { heldRepair: { reason: string; verifyContent: string } };
    };
    expect(park.toStatus).toBe('awaiting_question');
    expect(park.metadata.heldRepair).toMatchObject({
      reason: CURRENT,
      verifyContent: 'verify body',
    });
  });

  test('question body lists reasons of rounds 1 to 4', async () => {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2), REPAIR(4, 3)]);
    await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v');
    const body = writeWorkflowFile.mock.calls.find(
      (c) => (c as unknown[])[1] === 'question',
    ) as unknown as [number, string, string];
    for (let n = 1; n <= 4; n++) expect(body[2]).toContain(`| ${n}回目 | ${REASONS[n - 1]} |`);
    expect(body[2]).toContain('```json:options');
    expect(body[2]).toContain('"key": "continue"');
    expect(body[2]).toContain('"key": "stop"');
  });

  test('no second question after continue', async () => {
    injectRecords([
      APPROVE(1),
      REPAIR(2, 1),
      REPAIR(3, 2),
      REPAIR(4, 3),
      row(5, 'verify_rounds_continue'),
    ]);
    const r = await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v');
    expect(r.bounced).toBe(true);
    expect(askRows().some((x) => x.cause === 'verify_rounds_question')).toBe(false);
  });

  test('recount after re-approval', async () => {
    injectRecords([REPAIR(1, 1), REPAIR(2, 2), REPAIR(3, 3), APPROVE(4), REPAIR(5, 4)]);
    const r = await attemptVerifyRepair(1953, 'in_progress', '五回目の別の指摘', 'v');
    expect(r.bounced).toBe(true);
    expect(askRows().some((x) => x.cause === 'verify_rounds_question')).toBe(false);
  });

  test('non-convergence cutoff wins', async () => {
    const same = '同じ理由で何度も差し戻された: テストが足りない';
    const repeated = (id: number) => row(id, 'verify_repair', same);
    injectRecords([APPROVE(1), repeated(2), repeated(3), repeated(4)]);
    const r = await attemptVerifyRepair(1953, 'in_progress', same, 'v');
    expect(r.bounced).toBe(false);
    expect(r.questionHeld).toBeUndefined();
    expect(escalateBlockedTask).toHaveBeenCalledTimes(1);
    expect(askRows().some((x) => x.cause === 'verify_rounds_question')).toBe(false);
  });

  test('count failure falls back to repair', async () => {
    injectRecords([]);
    mockPrisma.workflowTransition.findMany.mockImplementation((() =>
      Promise.reject(new Error('db'))) as never);
    mockPrisma.workflowTransition.count.mockResolvedValue(3);
    const r = await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v');
    expect(r.bounced).toBe(true);
  });

  test('already answered question is not asked again after a re-ask answer', async () => {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2), REPAIR(4, 3)]);
    const r = await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v', {
      roundsAnswered: true,
    });
    expect(r.bounced).toBe(true);
  });

  test('a question that cannot be saved falls back to the plain bounce', async () => {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2), REPAIR(4, 3)]);
    writeWorkflowFile.mockRejectedValueOnce(new Error('disk'));
    const r = await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v');
    expect(r.bounced).toBe(true);
    expect(askRows().some((x) => x.cause === 'verify_rounds_question')).toBe(false);
  });

  test('a second verdict that loses the race parks nothing and restores the earlier question', async () => {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2), REPAIR(4, 3)]);
    readWorkflowFile.mockResolvedValue('earlier question');
    mockPrisma.task.updateMany.mockResolvedValue({ count: 0 }); // another verdict already moved the task
    const r = await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v');
    expect(r.bounced).toBe(false);
    expect(r.questionHeld).toBeUndefined();
    expect(askRows().some((x) => x.cause === 'verify_rounds_question')).toBe(false);
    const writes = writeWorkflowFile.mock.calls.map((c) => (c as unknown[])[2]);
    expect(writes.at(-1)).toBe('earlier question');
  });

  /** Run the fourth bounce and return what the park recorded, as the answer would read it back. */
  async function parkAtFourth() {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2), REPAIR(4, 3)]);
    const r = await attemptVerifyRepair(1953, 'in_progress', CURRENT, 'verify body');
    expect(r.questionHeld).toBe(true);
    const park = askRows().find((x) => x.cause === 'verify_rounds_question') as unknown as {
      metadata: Record<string, unknown>;
    };
    recordTransition.mockClear();
    enqueue.mockClear();
    return park.metadata;
  }

  test('stop answer after the fourth repair blocks with verify_many_rounds', async () => {
    const meta = await parkAtFourth();
    const { applyVerifyRoundsAnswer, readHeldRepair } =
      await import('../../services/workflow/verify-rounds-answer');
    const r = await applyVerifyRoundsAnswer({
      taskId: 1953,
      choice: 'stop',
      previousStatus: meta.previousStatus as string,
      held: readHeldRepair(meta)!,
      actor: 'user',
      extraMetadata: {},
    });
    expect(r.afterLock).toBeUndefined();
    expect((writeBlockedTaskWithReason.mock.calls[0] as unknown[])[1]).toMatchObject({
      taskId: 1953,
      cause: 'verify_many_rounds',
    });
    expect((escalateBlockedTask.mock.calls[0] as unknown[])[2]).toBe('verify_many_rounds');
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('continue answer after the fourth repair bounces, without handing back the spent budget', async () => {
    const meta = await parkAtFourth();
    const { applyVerifyRoundsAnswer, readHeldRepair } =
      await import('../../services/workflow/verify-rounds-answer');
    const r = await applyVerifyRoundsAnswer({
      taskId: 1953,
      choice: 'continue',
      previousStatus: meta.previousStatus as string,
      held: readHeldRepair(meta)!,
      actor: 'user',
      extraMetadata: {},
    });
    expect(await r.afterLock?.()).toBe('plan_approved');
    expect(enqueue).toHaveBeenCalled();
    const causes = askRows().map((x) => x.cause);
    // question_resolved opens a new repair window (resolveRepairWindowStart); the answer must not.
    expect(causes).not.toContain('question_resolved');
    expect(causes).toContain('verify_rounds_answered');
    expect(causes).toContain('verify_rounds_continue');
    const bounce = askRows().find((x) => x.cause === 'verify_repair') as unknown as {
      metadata: { attempt: number };
    };
    expect(bounce.metadata.attempt).toBe(4);
  });

  test('two verdicts at once leave the winner question text in place', async () => {
    injectRecords([APPROVE(1), REPAIR(2, 1), REPAIR(3, 2), REPAIR(4, 3)]);
    let stored = 'earlier question';
    readWorkflowFile.mockImplementation((async () => stored) as never);
    writeWorkflowFile.mockImplementation((async (_t: number, kind: string, content: string) => {
      if (kind === 'question') {
        await new Promise((resolve) => setTimeout(resolve, 5));
        stored = content;
      }
      return '/p/question.md';
    }) as never);
    mockPrisma.task.updateMany.mockReset();
    mockPrisma.task.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    const [a, b] = await Promise.all([
      attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v'),
      attemptVerifyRepair(1953, 'in_progress', CURRENT, 'v'),
    ]);
    expect([a.questionHeld, b.questionHeld].filter(Boolean)).toHaveLength(1);
    expect(askRows().filter((x) => x.cause === 'verify_rounds_question')).toHaveLength(1);
    for (let n = 1; n <= 4; n++) expect(stored).toContain(`| ${n}回目 | ${REASONS[n - 1]} |`);
  });
});
