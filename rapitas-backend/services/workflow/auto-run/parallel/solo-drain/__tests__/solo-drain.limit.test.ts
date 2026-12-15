/**
 * solo-drain.limit.test
 *
 * Task 1901 case table: a solo wait holds new work back for 30 minutes at most,
 * then the waiting task is postponed (`ended:limit_exceeded`, the wait stays
 * open) and holds again 60 minutes later. Times are offsets from T0 on an
 * injected clock; cause and reason names are written as strings on purpose.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import type { SelectionResult } from '../../../auto-run-selection-types';
import {
  ANY_FILE,
  MIN,
  OTHER_FILE,
  RUNNING_FILE,
  T0,
  planOf,
  seedWait,
  select,
  soloDb,
  task,
  waitRows,
  type FakeTask,
  type SoloDb,
  type SoloDbOptions,
} from './solo-drain.test-support';

// The env overrides would replace the limits the fake settings give.
beforeEach(() => {
  delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
});

const SEC = 1000;
const LIMIT = 'ended:limit_exceeded';

const running = (over: Partial<FakeTask> = {}) =>
  task(7, { status: 'in-progress', plan: planOf(RUNNING_FILE), ...over });
const anyTask = (over: Partial<FakeTask> = {}) =>
  task(20, { priority: 'low', plan: planOf(ANY_FILE), ...over });
const secondAny = () => task(19, { priority: 'low', plan: planOf('rapitas-backend/package.json') });
const other = (over: Partial<FakeTask> = {}) =>
  task(21, { priority: 'high', plan: planOf(OTHER_FILE), ...over });

const world = (over: Partial<SoloDbOptions> = {}) =>
  soloDb({ tasks: [running(), anyTask(), other()], heads: { 1: 7 }, ...over });
const drained = (over: Partial<SoloDbOptions> = {}) =>
  world({ tasks: [anyTask(), other()], heads: {}, ...over });

const seedEnd = (db: SoloDb, taskId: number, atMs: number, metadata: string) =>
  db.addTransition({
    taskId,
    cause: 'solo_wait_ended',
    createdAt: new Date(T0 + atMs),
    metadata,
  });
const seedLimit = (db: SoloDb, taskId: number, atMs: number) =>
  seedEnd(db, taskId, atMs, JSON.stringify({ themeId: 1, reason: 'limit_exceeded' }));

const picked = (result: SelectionResult) => (result.found ? result.taskId : null);
const held = (result: SelectionResult) =>
  !result.found && (result.rejected ?? []).every((r) => r.reason === 'solo_wait_drain');

describe('the hold ends 60 minutes after the wait began', () => {
  test('59m59s still holds', async () => {
    const db = world();
    seedWait(db, 20);
    expect(held(await select(db, 1, 60 * MIN - SEC))).toBe(true);
    expect(waitRows(db, 20)).toEqual(['started']);
    expect(picked(await select(db, 1, 60 * MIN))).toBe(21);
  });

  test('at 60m the wait is limited and another task is chosen', async () => {
    const db = world();
    seedWait(db, 20);
    expect(picked(await select(db, 1, 60 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT]);
  });

  test('after the limit no new started row', async () => {
    const db = world();
    seedWait(db, 20);
    await select(db, 1, 60 * MIN);
    expect(picked(await select(db, 1, 61 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT]);
  });

  test('holds again 60m after the limit', async () => {
    const db = world();
    seedWait(db, 20);
    await select(db, 1, 60 * MIN);
    expect(picked(await select(db, 1, 120 * MIN - SEC))).toBe(21);
    expect(held(await select(db, 1, 120 * MIN))).toBe(true);
  });

  test('the cycle repeats', async () => {
    const db = world();
    seedWait(db, 20);
    await select(db, 1, 60 * MIN);
    expect(held(await select(db, 1, 150 * MIN - SEC))).toBe(true);
    expect(picked(await select(db, 1, 150 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT, LIMIT]);
    expect(picked(await select(db, 1, 210 * MIN - SEC))).toBe(21);
    expect(held(await select(db, 1, 210 * MIN))).toBe(true);
  });

  test('another theme selects after the limit', async () => {
    const db = world({ tasks: [running(), anyTask(), other({ id: 30, themeId: 2 })] });
    seedWait(db, 20);
    expect(picked(await select(db, 2, 60 * MIN))).toBe(30);
    expect(picked(await select(db, 2, 61 * MIN))).toBe(30);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT]);
  });
});

describe('a postponed task still starts alone', () => {
  test('postponed task is chosen alone while resting', async () => {
    const db = drained();
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    expect(picked(await select(db, 1, 70 * MIN))).toBe(20);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT]);
  });

  test('no limit row when nothing runs', async () => {
    const db = world({ tasks: [running({ status: 'done' }), anyTask(), other()], heads: {} });
    seedWait(db, 20);
    expect(picked(await select(db, 1, 90 * MIN))).toBe(20);
    expect(waitRows(db, 20)).toEqual(['started']);
    // The same overdue wait is limited as soon as something runs.
    db.tasks.find((t) => t.id === 7)!.status = 'in-progress';
    db.runs[0]!.currentTaskId = 7;
    expect(picked(await select(db, 1, 91 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT]);
  });

  test('an unstartable postponed task is dropped', async () => {
    const db = drained({ tasks: [anyTask({ status: 'blocked' }), other()] });
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    expect(picked(await select(db, 1, 70 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT, 'ended:unstartable']);
  });

  test('a started postponed task ends the wait', async () => {
    const db = world({
      tasks: [anyTask({ status: 'in-progress' }), other({ plan: null, workflowStatus: 'draft' })],
      heads: { 1: 20 },
    });
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    expect(picked(await select(db, 1, 70 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT, 'ended:started']);
  });
});

describe('several waits and several rows', () => {
  test('a second wait does not take over the hold', async () => {
    const db = world({ tasks: [running(), anyTask(), secondAny(), other()] });
    seedWait(db, 20);
    seedWait(db, 19, 20 * MIN);
    expect(held(await select(db, 1, 60 * MIN - SEC))).toBe(true);
    expect(picked(await select(db, 1, 60 * MIN))).toBe(21);
    expect(picked(await select(db, 1, 80 * MIN))).toBe(21);
    expect(waitRows(db, 19)).toEqual(['started']);
    const again = await select(db, 1, 120 * MIN);
    expect(held(again)).toBe(true);
    expect(again.rejected![0]!.detail).toContain('task 20');
  });

  test('a late limit row opens nothing', async () => {
    const db = drained({ tasks: [anyTask(), secondAny(), other()] });
    seedWait(db, 20);
    seedEnd(db, 20, 40 * MIN, JSON.stringify({ reason: 'started' }));
    seedLimit(db, 20, 41 * MIN);
    seedWait(db, 19);
    seedLimit(db, 19, 60 * MIN);
    expect(picked(await select(db, 1, 70 * MIN))).toBe(19);
  });

  test('a late limit row of an earlier wait does not mark the new one', async () => {
    const db = drained();
    seedWait(db, 20);
    seedEnd(db, 20, 90 * MIN, JSON.stringify({ reason: 'unstartable' }));
    seedWait(db, 20, 100 * MIN);
    // A selection that read the earlier wait writes its limit only now.
    seedLimit(db, 20, 100 * MIN + SEC);
    expect(picked(await select(db, 1, 101 * MIN))).toBe(21);
  });

  test('a plain end clears the postponed wait', async () => {
    const db = world();
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    // Still open after the limit: no second clock is started.
    await select(db, 1, 65 * MIN);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT]);
    seedEnd(db, 20, 70 * MIN, JSON.stringify({ reason: 'unstartable' }));
    // The new clock ends after the shared rest (120m), so its own 30 minutes decide.
    await select(db, 1, 100 * MIN);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT, 'ended:unstartable', 'started']);
    expect(picked(await select(db, 1, 130 * MIN - SEC))).toBe(21);
    expect(held(await select(db, 1, 130 * MIN))).toBe(true);
  });

  test('a doubled limit row keeps one wait', async () => {
    const db = world();
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    seedLimit(db, 20, 61 * MIN);
    expect(picked(await select(db, 1, 121 * MIN - SEC))).toBe(21);
    expect(held(await select(db, 1, 121 * MIN))).toBe(true);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT, LIMIT]);
  });
});

describe('the rest outlives the wait that recorded the limit', () => {
  /** Task 20 waits from 0 and task 19 from 20m, with task 7 running. */
  const twoWaits = () => {
    const db = world({ tasks: [running(), anyTask(), secondAny(), other()] });
    seedWait(db, 20);
    seedWait(db, 19, 20 * MIN);
    return db;
  };
  /** No hold and no limit row until 120m, then task 19 holds. */
  const restsUntil120 = async (db: SoloDb, firstAt: number) => {
    expect(picked(await select(db, 1, firstAt))).toBe(21);
    expect(waitRows(db, 19)).toEqual(['started']);
    expect(picked(await select(db, 1, 120 * MIN - SEC))).toBe(21);
    const again = await select(db, 1, 120 * MIN);
    expect(held(again)).toBe(true);
    expect(again.rejected![0]!.detail).toContain('task 19');
  };

  test('a limited wait that becomes unstartable hands no hold to the next one', async () => {
    const db = twoWaits();
    await select(db, 1, 60 * MIN);
    db.tasks.find((t) => t.id === 20)!.status = 'blocked';
    await restsUntil120(db, 70 * MIN);
    expect(waitRows(db, 20)).toEqual(['started', LIMIT, 'ended:unstartable']);
  });

  test.each([
    'unstartable',
    'not_any',
    'started',
    'drained_not_started',
    'cannot_start_alone',
    'blocker_stalled',
  ])('first selection at 80m after the limited wait ended as %s', async (reason) => {
    const db = twoWaits();
    seedLimit(db, 20, 60 * MIN);
    seedEnd(db, 20, 70 * MIN, JSON.stringify({ reason }));
    await restsUntil120(db, 80 * MIN);
  });

  test('a new wait of the same task inside the rest does not hold either', async () => {
    const db = world();
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    seedEnd(db, 20, 70 * MIN, JSON.stringify({ reason: 'unstartable' }));
    seedWait(db, 20, 80 * MIN);
    expect(picked(await select(db, 1, 120 * MIN - SEC))).toBe(21);
    expect(held(await select(db, 1, 120 * MIN))).toBe(true);
  });

  test('a limit written after its wait had ended still rests the others', async () => {
    const db = twoWaits();
    seedEnd(db, 20, 60 * MIN - SEC, JSON.stringify({ reason: 'unstartable' }));
    seedLimit(db, 20, 60 * MIN);
    await restsUntil120(db, 80 * MIN);
  });

  test('the closed limit of another theme of the repository rests this one', async () => {
    const db = world({
      tasks: [running(), anyTask({ themeId: 2 }), secondAny(), other()],
    });
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    seedEnd(db, 20, 70 * MIN, JSON.stringify({ reason: 'unstartable' }));
    seedWait(db, 19, 20 * MIN);
    await restsUntil120(db, 80 * MIN);
  });

  test('a limit of another repository rests nothing', async () => {
    const db = world({
      tasks: [running(), anyTask({ themeId: 9 }), secondAny(), other()],
    });
    seedWait(db, 20);
    seedLimit(db, 20, 60 * MIN);
    seedWait(db, 19, 20 * MIN);
    expect(held(await select(db, 1, 70 * MIN))).toBe(true);
  });

  test('a limit write that fails halfway keeps the rest of the one that was written', async () => {
    const db = twoWaits();
    db.transitions[1]!.createdAt = new Date(T0);
    const create = db.prisma.workflowTransition.create;
    let writes = 0;
    db.prisma.workflowTransition.create = async (a) => {
      if (++writes === 2) throw new Error('db down');
      return create(a);
    };
    expect(picked(await select(db, 1, 60 * MIN))).toBe(21);
    db.prisma.workflowTransition.create = create;
    // Task 19 was written, task 20 was not; closing 19 must not bring the hold back.
    expect(waitRows(db, 19)).toEqual(['started', LIMIT]);
    seedEnd(db, 19, 61 * MIN, JSON.stringify({ reason: 'unstartable' }));
    db.tasks.find((t) => t.id === 19)!.status = 'blocked';
    expect(picked(await select(db, 1, 62 * MIN))).toBe(21);
    expect(waitRows(db, 20)).toEqual(['started']);
    expect(held(await select(db, 1, 120 * MIN))).toBe(true);
  });
});

describe('failures and restarts', () => {
  test('a failed limit write keeps selecting', async () => {
    const db = world();
    seedWait(db, 20);
    db.prisma.workflowTransition.create = async () => {
      throw new Error('db down');
    };
    expect(picked(await select(db, 1, 60 * MIN))).toBe(21);
  });

  test.each(['not json', 'null', '{}'])('broken metadata ends the wait: %s', async (metadata) => {
    const control = drained();
    seedWait(control, 20);
    seedLimit(control, 20, 60 * MIN);
    expect(picked(await select(control, 1, 70 * MIN))).toBe(20);

    const db = drained();
    seedWait(db, 20);
    seedEnd(db, 20, 60 * MIN, metadata);
    expect(picked(await select(db, 1, 70 * MIN))).toBe(21);
  });

  test('the postponed state survives a restart', async () => {
    const before = world();
    seedWait(before, 20);
    await select(before, 1, 60 * MIN);
    const after = world({ transitions: structuredClone(before.transitions) });
    expect(picked(await select(after, 1, 120 * MIN - SEC))).toBe(21);
    expect(held(await select(after, 1, 120 * MIN))).toBe(true);
  });
});
