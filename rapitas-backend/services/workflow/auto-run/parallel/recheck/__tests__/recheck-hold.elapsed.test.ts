/**
 * recheck-hold.elapsed.test
 *
 * Task 1831: while an implementer stays held, the cycle log gets a record every
 * five minutes with the reason, the opponent (or the tasks compared against) and
 * the time held. Only the clock is substituted; no real waiting.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../../../config/logger', () => ({
  logger: noop,
  createLogger: () => noop,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
// Mode settings fall back to the built-in defaults instead of opening a real database.
mock.module('../../../../../../config/database', () => ({ prisma: {} }));
const events: Array<{ evt: string; fields: Record<string, unknown> }> = [];
mock.module('../../../../../observability', () => ({
  logCycleEvent: (evt: string, fields: Record<string, unknown>) => events.push({ evt, fields }),
}));

const { newWorld, fakePrisma, gateDeps, mark, plan, runningSet, IMPLEMENTER, THEME1 } =
  await import('./recheck-fake.test-support');
const { makeSlotWorld } = await import('../../slot/__tests__/slot-fake.test-support');
const { guardParallelRecheck } = await import('../recheck-gate');
const { holdImplementer, noOpponent } = await import('../recheck-hold');
const { clearRecheckHold, resetRecheckHoldState } = await import('../recheck-state');

const INTERVAL = 300_000;
const FILE = 'rapitas-backend/services/alpha/a.ts';

let w: ReturnType<typeof newWorld>;
const evaluate = (h = noOpponent('candidate_files_missing', 'no planned files to compare')) =>
  holdImplementer(
    {
      taskId: 20,
      themeId: 1,
      transition: IMPLEMENTER,
      currentStatus: 'plan_approved' as never,
      prisma: fakePrisma(w),
      now: () => w.clock,
    },
    null,
    h,
  );
/** Evaluate `ms` after the previous evaluation. */
const after = (ms: number, h?: Parameters<typeof evaluate>[0]) => {
  w.clock += ms;
  return evaluate(h);
};
const records = () =>
  events.filter((e) => e.fields.cause === 'parallel_recheck_still_held').map((e) => e.fields);
const holdMs = () => records().map((r) => r.holdMs);

beforeEach(() => {
  events.length = 0;
  resetRecheckHoldState();
  w = newWorld();
});

describe('periodic record of a continuing hold', () => {
  test('a hold with nothing compared records an empty list', async () => {
    await evaluate();
    await after(INTERVAL);
    expect(events.filter((e) => e.fields.cause === 'parallel_recheck_still_held')).toEqual([
      {
        evt: 'task.deferred',
        fields: {
          cause: 'parallel_recheck_still_held',
          task: 20,
          theme: 1,
          opponent: null,
          comparedTaskIds: [],
          reason: 'candidate_files_missing',
          holdMs: INTERVAL,
          files: [],
          msg: 'implementer still held',
        },
      },
    ]);
  });

  test('no record one ms before the interval', async () => {
    await evaluate();
    await after(INTERVAL - 1);
    expect(records()).toEqual([]);
    await after(1);
    expect(holdMs()).toEqual([INTERVAL]);
  });

  test('one record exactly at the interval', async () => {
    await evaluate();
    await after(INTERVAL);
    await after(10_000);
    expect(holdMs()).toEqual([INTERVAL]);
    expect(records()[0]!.reason).toBe('candidate_files_missing');
  });

  test('records again at the next interval', async () => {
    await evaluate();
    await after(INTERVAL);
    await after(INTERVAL);
    expect(holdMs()).toEqual([INTERVAL, 2 * INTERVAL]);
  });

  test('a gap of exactly two intervals continues the hold', async () => {
    await evaluate();
    await after(2 * INTERVAL);
    expect(holdMs()).toEqual([2 * INTERVAL]);
  });

  test('a longer gap restarts the clock', async () => {
    await evaluate();
    await after(2 * INTERVAL + 1);
    expect(records()).toEqual([]);
    await after(INTERVAL);
    expect(holdMs()).toEqual([INTERVAL]);
  });

  test('concurrent evaluations record once', async () => {
    await evaluate();
    w.clock += INTERVAL;
    await Promise.all([evaluate(), evaluate()]);
    expect(holdMs()).toEqual([INTERVAL]);
  });

  test('a pass restarts the clock', async () => {
    await evaluate();
    await after(INTERVAL - 1);
    clearRecheckHold(20);
    await after(1);
    expect(records()).toEqual([]);
    await after(INTERVAL);
    expect(holdMs()).toEqual([INTERVAL]);
  });

  test('a changed reason keeps the start', async () => {
    await evaluate();
    await after(INTERVAL, {
      opponentTaskId: 10,
      reason: 'file_overlap',
      detail: 'overlap',
      files: Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`),
      exempt: false,
      missing: 'running_item',
    });
    expect(records()[0]).toMatchObject({
      opponent: 10,
      reason: 'file_overlap',
      holdMs: INTERVAL,
      missing: 'running_item',
    });
    expect(records()[0]!.files).toHaveLength(20);
  });

  test('after a restart the periodic record still appears', async () => {
    await evaluate();
    resetRecheckHoldState();
    events.length = 0;
    await after(10_000);
    expect(events).toEqual([]);
    await after(INTERVAL);
    expect(holdMs()).toEqual([INTERVAL]);
  });

  test('a failed signature read does not stop the record', async () => {
    w.heldReadFails = true;
    await evaluate();
    await after(INTERVAL);
    await after(INTERVAL);
    expect(holdMs()).toEqual([INTERVAL, 2 * INTERVAL]);
  });

  test('the periodic record writes no transition row', async () => {
    await evaluate();
    const before = w.transitions.length;
    await after(INTERVAL);
    expect(holdMs()).toEqual([INTERVAL]);
    expect(w.transitions).toHaveLength(before);
  });
});

describe('through the production gate', () => {
  /** Run the gate twice, one interval apart, over a marked task 20 behind head 10. */
  async function twiceMarked(candidatePlan: string) {
    w.sets[1] = runningSet(10, 20);
    mark(w, 20, 5_000);
    w.plans[10] = plan(FILE);
    w.plans[20] = candidatePlan;
    const run = () =>
      guardParallelRecheck(
        20,
        IMPLEMENTER,
        THEME1,
        'plan_approved' as never,
        'standard',
        gateDeps(w),
      );
    expect((await run()).done).toBe(true);
    w.clock += INTERVAL;
    expect((await run()).done).toBe(true);
  }

  test('entry: a continuing hold is recorded through the gate', async () => {
    await twiceMarked(plan(FILE));
    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({ opponent: 10, reason: 'file_overlap', holdMs: INTERVAL });
  });

  test('entry: marked candidate_files_missing names the compared tasks', async () => {
    await twiceMarked('# plan');
    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({
      opponent: null,
      reason: 'candidate_files_missing',
      comparedTaskIds: [10],
      holdMs: INTERVAL,
    });
  });

  test('entry: unmarked candidate_files_missing names the compared tasks', async () => {
    const slot = makeSlotWorld();
    slot.plans[20] = '# plan';
    const run = () =>
      guardParallelRecheck(
        20,
        IMPLEMENTER,
        THEME1,
        'plan_approved' as never,
        'standard',
        slot.deps,
      );
    expect((await run()).done).toBe(true);
    slot.clock += INTERVAL;
    expect((await run()).done).toBe(true);
    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({
      opponent: null,
      reason: 'candidate_files_missing',
      comparedTaskIds: [10],
      holdMs: INTERVAL,
    });
  });
});
