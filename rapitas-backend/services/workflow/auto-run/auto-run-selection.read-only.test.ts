/**
 * auto-run-selection.read-only.test
 *
 * Task 2098: the yield judgement runs another theme's selection without writing,
 * while the same selection without the option still claims and records.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  baseTables,
  fakeDb,
  item,
  resetState,
  run,
  task,
} from './parallel/__tests__/fake-yield-db.test-support';
import type { Tables } from './parallel/__tests__/fake-yield-db.test-support';

const { selectNextTask } = await import('./auto-run-selection');
const { findThemeToYieldTo } = await import('./parallel/headless-theme-yield');
const { buildParkResult } = await import('./parallel/parked-mark');
const { listWaiting, resetWaitAging } = await import('./auto-run-wait-aging');
const { drainedTooLong, hasDrainedTooLong } =
  await import('./parallel/solo-drain/solo-drain-release');
const { SOLO_WAIT_STARTED_CAUSE } = await import('../record-only-causes');

let t: Tables;
const PARKED = buildParkResult({
  kind: 'decision',
  peerTaskIds: [],
  peerPrNumbers: [],
  files: [],
  since: new Date(0).toISOString(),
  until: null,
  reason: 'answered — waiting for a theme slot',
});

beforeEach(() => {
  resetState();
  resetWaitAging();
  t = baseTables();
});

const answeredY = () => {
  t.tasks.push(
    task(20, 2, { status: 'in-progress', workflowStatus: 'plan_approved', priority: 'high' }),
  );
  t.items.push(item(1, 20, { result: PARKED }));
};

/** Theme 3 shares Y's repository and runs task 30; an any-scoped task 40 has waited 40 minutes. */
const soloWait = () => {
  t.runs.push(run(3, { currentTaskId: 30 }));
  t.themes.push({ id: 3, workingDirectory: 'C:/repo-y' });
  t.tasks.push(task(30, 3, { status: 'in-progress' }), task(40, 2));
  t.plans[40] = '- `package.json`';
  t.transitions.push({
    id: 1,
    taskId: 40,
    cause: SOLO_WAIT_STARTED_CAUSE,
    createdAt: new Date(Date.now() - 40 * 60_000),
    metadata: '{}',
  });
};

const select = (readOnly: boolean) =>
  selectNextTask(fakeDb(t), 2, 'priority', [], 1, null, undefined, undefined, { readOnly });

describe('読み取り専用の判定', () => {
  test('回答済み待機の Y に譲るとき、Y の印と行は変わらない', async () => {
    answeredY();
    expect(await findThemeToYieldTo(fakeDb(t), 1, 1)).toBe(2);
    expect(t.items[0]!.result).toBe(PARKED);
    expect(listWaiting(2)).toEqual([]);
  });

  test('判定は書き込み0件', async () => {
    answeredY();
    await findThemeToYieldTo(fakeDb(t), 1, 1);
    expect(t.writes).toEqual([]);
  });

  test('指定なしの選定は印の取得と記録を今までどおり行う', async () => {
    answeredY();
    expect(await select(false)).toMatchObject({ found: true, taskId: 20 });
    expect(t.writes).toContain('workflowQueueItem.updateMany');
    expect(t.writes).toContain('workflowTransition.create');
    expect(t.items[0]!.result).not.toBe(PARKED);
  });

  test('指定なしの選定は待ち時間の時計を進める', async () => {
    t.tasks.push(task(20, 2, { priority: 'high' }), task(21, 2, { priority: 'high' }));
    await select(true);
    expect(listWaiting(2)).toEqual([]);
    await select(false);
    expect(listWaiting(2).map((w) => w.taskId)).toEqual([21]);
  });

  test('単独待ちは反映し、書かない', async () => {
    soloWait();
    expect(await select(true)).toMatchObject({
      found: false,
      rejected: expect.arrayContaining([expect.objectContaining({ reason: 'solo_wait_drain' })]),
    });
    expect(await findThemeToYieldTo(fakeDb(t), 1, 1)).toBeNull();
    expect(t.writes).toEqual([]);
  });

  test('始められない単独待ちは、読み取り専用では閉じず、通常の選定が閉じる', async () => {
    soloWait();
    t.tasks.find((x) => x.id === 40)!.autoRunExcluded = true;
    // Another candidate, so the selection reaches the solo wait at all.
    t.tasks.push(task(41, 2));
    await select(true);
    expect(t.writes).toEqual([]);
    await select(false);
    expect(t.writes).toContain('workflowTransition.create');
  });

  test('時計の読み取りは計測を始めも延ばしもしない', () => {
    const db = fakeDb(t);
    expect(hasDrainedTooLong(db, 1, 0)).toBe(false);
    for (let now = 0; now <= 300_000; now += 50_000) drainedTooLong(db, 1, now);
    expect(hasDrainedTooLong(db, 1, 300_000)).toBe(true);
    expect(hasDrainedTooLong(db, 1, 360_001)).toBe(false);
    expect(hasDrainedTooLong(db, 1, 360_000)).toBe(true);
  });
});
