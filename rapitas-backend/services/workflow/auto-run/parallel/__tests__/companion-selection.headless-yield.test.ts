/**
 * companion-selection.headless-yield.test
 *
 * Task 2098: with one global slot left, a theme takes no companion while another
 * running theme has no head and a task it could start now.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  baseTables,
  fakeDb,
  item,
  resetState,
  run,
  state,
  task,
} from './fake-yield-db.test-support';
import type { Tables } from './fake-yield-db.test-support';

mock.module('../../auto-run-advance-active', () => ({ advanceActiveTask: async () => {} }));

const { selectCompanionTask } = await import('../companion-selection');
const { selectAndEnqueueNextTask } = await import('../../auto-run-advance-select');
const { advanceThemeOnce } = await import('../../tick/advance-theme');
const { buildParkResult } = await import('../parked-mark');
const hold = await import('../../../../scheduling/calendar-slot/calendar-hold-state');

let t: Tables;
const YIELD = { selected: null, reason: 'yield_headless_theme' };
const select = () => selectCompanionTask(fakeDb(t), 1, 'priority');
const parked = (kind: 'decision' | 'approval') =>
  buildParkResult({
    kind,
    peerTaskIds: [],
    peerPrNumbers: [],
    files: [],
    since: new Date(0).toISOString(),
    until: null,
    reason: 'answered — waiting for a theme slot',
  });
/** Adds a task of theme 2. */
const addY = (id: number, over: Record<string, unknown> = {}) => t.tasks.push(task(id, 2, over));
/** Adds a queued CI repair of task 20; `admitted: false` is the legacy shape. */
const addRepair = (admitted = true, over: Record<string, unknown> = {}) => {
  t.items.push(
    item(1, 20, {
      priority: 60,
      result: admitted
        ? JSON.stringify({ ciRepairAdmission: { transitionId: 7, attempt: 1, state: 'pending' } })
        : null,
      ...over,
    }),
  );
  t.transitions.push({
    id: 7,
    taskId: 20,
    cause: 'ci_repair',
    fromStatus: 'verify_done',
    toStatus: 'plan_approved',
    metadata: '{"attempt":1}',
    createdAt: new Date(1_000),
  });
};
/** A task of theme 2 awaiting CI with no PR, so the head path cannot read the wait. */
const addUnreadableCiWait = () => {
  addY(29, { status: 'in-progress', workflowStatus: 'verify_done' });
  t.transitions.push({
    id: 50,
    taskId: 29,
    cause: 'verify_awaiting_required_merge',
    fromStatus: 'in_progress',
    toStatus: 'verify_done',
    metadata: '{}',
    createdAt: new Date(1_000),
  });
};
/** Makes every task list read of theme 2 pass through `onRead`. */
const spyThemeTwo = (onRead: () => void) => {
  const db = fakeDb(t);
  const findMany = db.task.findMany.bind(db.task);
  db.task.findMany = (async (a: { where?: { themeId?: unknown } }) => {
    if (a.where?.themeId === 2) onRead();
    return findMany(a as never);
  }) as never;
  return db;
};
const unreadable = () => {
  throw new Error('read failed');
};

beforeEach(() => {
  resetState();
  hold.resetCalendarHoldState();
  t = baseTables();
  process.env.RAPITAS_RESOURCE_GATE_ENABLED = 'off';
});
afterEach(() => {
  delete process.env.RAPITAS_CALENDAR_GATE_ENABLED;
  delete process.env.RAPITAS_RESOURCE_GATE_ENABLED;
});

describe('場面表', () => {
  test('場面1: 回答済みで待機する Y に枠を残す', async () => {
    addY(20, { status: 'in-progress', workflowStatus: 'plan_approved' });
    t.items.push(item(1, 20, { result: parked('decision') }));
    expect(await select()).toEqual(YIELD);
    expect(state.enqueued).toEqual([]);
    // Logged once per theme pair and interval, so only the first yield of this file shows it.
    expect(state.events).toContainEqual({
      evt: 'task.deferred',
      fields: expect.objectContaining({ theme: 1, cause: 'yield_headless_theme', yieldTo: 2 }),
    });
  });
  test('場面1: 未着手のある Y に枠を残す', async () => {
    addY(20);
    expect(await select()).toEqual(YIELD);
  });
  test('場面2: 依存待ちだけの Y には譲らない', async () => {
    addY(20, { deps: [21] });
    addY(21, { status: 'in-progress', autoRunExcluded: true });
    expect(await select()).toEqual({ selected: 11 });
  });
  test('場面3: 人の判断待ちと対象外だけの Y には譲らない', async () => {
    addY(20, { status: 'in-progress', workflowStatus: 'awaiting_question' });
    addY(21, { status: 'in-progress', workflowStatus: 'plan_created' });
    addY(22, { autoRunExcluded: true });
    t.items.push(item(1, 21, { result: parked('approval') }));
    expect(await select()).toEqual({ selected: 11 });
  });
  test('場面4: 先頭のある Y には譲らない', async () => {
    addY(20);
    addY(30, { status: 'in-progress' });
    t.runs[1] = run(2, { currentTaskId: 30 });
    // Global limit 3 keeps exactly one slot free while both themes hold a head.
    t.settings.autoRunMaxConcurrency = 3;
    expect(await select()).toEqual({ selected: 11 });
  });
  test.each([
    ['停止', { status: 'stopped' }],
    ['一時停止', { status: 'paused' }],
    ['無効', { enabled: false }],
  ])('場面5: 動いていない Y には譲らない(%s)', async (_name, over) => {
    addY(20);
    t.runs[1] = run(2, over);
    expect(await select()).toEqual({ selected: 11 });
  });
  test('場面6: 読めない Y には譲らない', async () => {
    addY(20);
    expect(await selectCompanionTask(spyThemeTwo(unreadable), 1, 'priority')).toEqual({
      selected: 11,
    });
  });
});

describe('CI の修理と再開待ち', () => {
  // The unreadable CI wait blocks ordinary selection, so only the repair path can yield.
  beforeEach(() => addUnreadableCiWait());

  test('CI の修理を始められる Y に枠を残す', async () => {
    addY(20, { status: 'in-progress', workflowStatus: 'plan_approved' });
    addRepair();
    expect(await select()).toEqual(YIELD);
  });
  test('再開待ちを始められる Y に枠を残す', async () => {
    addY(20, { status: 'in-progress', workflowStatus: 'plan_approved' });
    t.items.push(
      item(1, 20, {
        result: JSON.stringify({
          ciRepairContinuation: { phase: 'plan_approved', transitionId: 7, slotReturned: true },
        }),
      }),
    );
    expect(await select()).toEqual(YIELD);
  });
  test('依存待ちの修理だけの Y には譲らない', async () => {
    addY(20, { status: 'in-progress', workflowStatus: 'plan_approved', deps: [21] });
    addY(21, { status: 'in-progress', autoRunExcluded: true });
    addRepair(true, { dependencies: '[21]' });
    expect(await select()).toEqual({ selected: 11 });
  });
  test('旧形式の修理は行を書かずに判定する', async () => {
    addY(20, { status: 'in-progress', workflowStatus: 'plan_approved' });
    addRepair(false);
    expect(await select()).toEqual(YIELD);
    expect(t.items[0]!.result).toBeNull();
  });
});

describe('境界', () => {
  test('他テーマや候補が無ければ同伴を入れる', async () => {
    expect(await select()).toEqual({ selected: 11 });
    t = baseTables();
    t.runs.pop();
    expect(await select()).toEqual({ selected: 11 });
  });
  test('残り枠が2以上なら他テーマを読まない', async () => {
    addY(20);
    t.settings.autoRunMaxConcurrency = 3;
    let reads = 0;
    const db = spyThemeTwo(() => reads++);
    expect(await selectCompanionTask(db, 1, 'priority')).toEqual({ selected: 11 });
    expect(reads).toBe(0);
  });
  test('満杯なら今と同じ理由を返す', async () => {
    addY(20);
    t.runs.push(run(3, { currentTaskId: 30 }));
    t.tasks.push(task(30, 3, { status: 'in-progress' }));
    expect(await select()).toEqual({ selected: null, reason: 'concurrency_limit' });
  });
  test('読めないテーマを飛ばして次を見る', async () => {
    addY(20);
    t.runs.push(run(3));
    t.themes.push({ id: 3, workingDirectory: 'C:/repo-z' });
    t.tasks.push(task(30, 3));
    expect(await selectCompanionTask(spyThemeTwo(unreadable), 1, 'priority')).toEqual(YIELD);
  });
  test('停止した Y には次の回で譲らない', async () => {
    addY(20);
    expect(await select()).toEqual(YIELD);
    t.runs[1]!.status = 'stopped';
    expect(await select()).toEqual({ selected: 11 });
  });
});

describe('保留中の Y には譲らない', () => {
  beforeEach(() => addY(20));

  test('再起動待ち', async () => {
    state.restartWait = true;
    // The reservation itself refuses X during a restart wait; only the yield must not be the reason.
    expect(await select()).toEqual({ selected: null, reason: 'companion_write_failed' });
  });
  test('Y がカレンダー保留中なら同伴を入れる', async () => {
    process.env.RAPITAS_CALENDAR_GATE_ENABLED = 'true';
    state.busy = true;
    expect(await select()).toEqual({ selected: 11 });
  });
  test('Y がマージ待ちの保留中なら同伴を入れる', async () => {
    state.barrierEnabled = true;
    t.themes[1]!.workingDirectory = null;
    addY(28, { status: 'done' });
    t.prs.push({ prNumber: 5, linkedTaskId: 28, state: 'open', createdAt: new Date(0) });
    expect(await select()).toEqual({ selected: 11 });
  });
  test('CI 待ちの PR が読めない', async () => {
    addUnreadableCiWait();
    expect(await select()).toEqual({ selected: 11 });
  });
  test('上書き指定は消費しない', async () => {
    process.env.RAPITAS_CALENDAR_GATE_ENABLED = 'true';
    state.busy = true;
    hold.requestCalendarGateOverride(2);
    expect(await select()).toEqual(YIELD);
    expect(hold.consumeCalendarGateOverride(2)).toBe(true);
  });
});

describe('本番の入口', () => {
  test('X の見回りは同伴を入れず、続く Y の見回りが先頭を投入する', async () => {
    addY(20, { status: 'in-progress', workflowStatus: 'plan_approved' });
    t.items.push(item(1, 20, { result: parked('decision') }));
    const db = fakeDb(t);
    await selectAndEnqueueNextTask(db, 1, 'priority', 1, new Map());
    expect(state.enqueued).toEqual([]);
    await selectAndEnqueueNextTask(db, 2, 'priority', 1, new Map());
    expect(state.enqueued).toEqual([20]);
    expect(t.runs[1]!.currentTaskId).toBe(20);
  });
  test('スケジューラの1ステップでも X は同伴を入れない', async () => {
    addY(20);
    fakeDb(t);
    await advanceThemeOnce({
      themeId: 1,
      currentTaskId: 10,
      order: 'priority',
      globalActive: 1,
      lastRunAt: null,
      companionTasksJson: null,
      barrierHoldSince: new Map(),
      haltIfExceeded: async () => false,
    });
    expect(state.enqueued).toEqual([]);
    expect(t.runs[0]!.companionTasksJson).toBeNull();
  });
});
