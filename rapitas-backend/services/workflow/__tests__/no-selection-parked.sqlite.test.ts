/**
 * no-selection-parked.sqlite.test
 *
 * Task 1691, real SQLite: a theme whose selection candidates are all parked (and that has
 * nothing waiting on a human) is not a stall; every other reason still is.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  db,
  warnings,
  cycleEvents,
  resetFixture,
  seedAutoRun,
  seedItem,
  seedTask,
  snapshot,
} from './ci-wait-detectors.support';
import { buildParkResult, type ParkKind } from '../auto-run/parallel/parked-mark';

mock.module('../auto-run/auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: async () => {},
}));

const { detectZeroProgressWhileRunning, resetZeroProgressTracker } =
  await import('../workflow-reconciler-zero-progress');
const { checkNoSelectionProgress, resetNoSelectionTracker, NO_SELECTION_THRESHOLD_MS } =
  await import('../auto-run-no-selection-watch');

const WAITING_EVENT = 'theme.waiting_for_parked_candidates';
const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.now();
const LATER = NOW + NO_SELECTION_THRESHOLD_MS + 1;

let themeId = 0;

beforeEach(async () => {
  themeId = await resetFixture();
  await db.userSettings.deleteMany();
  resetZeroProgressTracker();
  resetNoSelectionTracker();
  await seedAutoRun(themeId, null);
});

/** A candidate parked before its implementer, still `queued` without a theme slot. */
async function seedParked(kind: ParkKind = 'operator', untilMs = NOW + 10 * HOUR_MS) {
  const taskId = await seedTask(themeId, 'in-progress', 'plan_approved');
  const itemId = await seedItem(taskId, themeId, 'queued', 'implement');
  await db.workflowQueueItem.update({
    where: { id: itemId },
    data: {
      result: buildParkResult({
        kind,
        peerTaskIds: [],
        peerPrNumbers: [],
        files: [],
        since: new Date(NOW - HOUR_MS).toISOString(),
        until: new Date(untilMs).toISOString(),
        reason: 'test wait',
      }),
    },
  });
  return { taskId, itemId };
}

/** Verdicts of two observations further apart than the threshold. */
async function observe(): Promise<[string, string]> {
  const first = await checkNoSelectionProgress(themeId, NOW);
  return [first, await checkNoSelectionProgress(themeId, LATER)];
}

const waitingEvents = () => cycleEvents.filter(([name]) => name === WAITING_EVENT);

describe('候補が全部待機中', () => {
  test('10分を超えても件数0・通知なし・WARN なし・行の変化なし', async () => {
    await seedParked();
    await seedParked();
    const before = await snapshot();

    await detectZeroProgressWhileRunning(NOW);
    expect(await detectZeroProgressWhileRunning(LATER)).toBe(0);

    expect(await db.notification.count()).toBe(0);
    expect(warnings).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  test('3周回しても新しいイベントはエピソードごとに1回', async () => {
    await seedParked();

    for (const at of [NOW, LATER, LATER + NO_SELECTION_THRESHOLD_MS]) {
      expect<string>(await checkNoSelectionProgress(themeId, at)).toBe('awaiting-parked');
    }

    expect(waitingEvents()).toEqual([
      [
        WAITING_EVENT,
        expect.objectContaining({
          theme: themeId,
          ok: true,
          cause: 'all_candidates_parked',
          candidates: 1,
        }),
      ],
    ]);
  });

  test('待機の解除後は起点から測り直し、次の待機は再び記録する', async () => {
    const { itemId } = await seedParked();
    await observe();
    const parked = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } });
    await db.workflowQueueItem.update({ where: { id: itemId }, data: { result: null } });

    expect(await checkNoSelectionProgress(themeId, LATER + 1)).toBe('armed');
    expect(await checkNoSelectionProgress(themeId, LATER + NO_SELECTION_THRESHOLD_MS + 2)).toBe(
      'reported',
    );

    await db.workflowQueueItem.update({ where: { id: itemId }, data: { result: parked.result } });
    await checkNoSelectionProgress(themeId, LATER + NO_SELECTION_THRESHOLD_MS + 3);
    expect(waitingEvents()).toHaveLength(2);
  });
});

// A task an operator excluded from auto-run is that person's decision, not a wait on them: tsunagu's
// conflict task parked behind its sibling PR was reported as a stall because 17 tasks of the theme
// were excluded (2026-12-21 01:37).
describe('自動実行の対象外のタスクは、人を待つ理由に数えない', () => {
  test('全候補待機で、ほかは対象外のタスクだけ', async () => {
    await seedParked();
    for (let i = 0; i < 3; i++) {
      const excluded = await seedTask(themeId, 'todo', 'draft');
      await db.task.update({ where: { id: excluded }, data: { autoRunExcluded: true } });
    }
    expect(await observe()).toEqual(['awaiting-parked', 'awaiting-parked']);
    expect(await db.notification.count()).toBe(0);
    expect(waitingEvents()).toHaveLength(1);
  });
});

describe('待機以外の理由があれば従来どおり通知する', () => {
  async function expectReported(): Promise<void> {
    expect(await observe()).toEqual(['armed', 'reported']);
    expect(await db.notification.count()).toBe(1);
    expect(waitingEvents()).toEqual([]);
  }

  test('待機していない候補が1件でも混在する', async () => {
    await seedParked();
    await seedTask(themeId, 'todo', 'draft');
    await expectReported();
  });

  test('候補が0件でタスクも無い', async () => {
    await expectReported();
  });

  test('operator の待機が期限ちょうど', async () => {
    await seedParked('operator', NOW);
    await expectReported();
  });

  test('全候補待機でも回答待ちのタスクがある', async () => {
    await seedParked();
    await seedTask(themeId, 'todo', 'awaiting_question');
    await expectReported();
  });

  test('全候補待機で、対象外のタスクに加えて回答待ちのタスクがある', async () => {
    await seedParked();
    const excluded = await seedTask(themeId, 'todo', 'draft');
    await db.task.update({ where: { id: excluded }, data: { autoRunExcluded: true } });
    await seedTask(themeId, 'todo', 'awaiting_question');
    await expectReported();
  });

  test('ワークフローが全体で停止している', async () => {
    await seedParked();
    await db.userSettings.create({ data: { workflowDisabledGlobally: true } });
    await expectReported();
  });

  test('判定の読み取りが失敗したら免除しない', async () => {
    await seedParked();
    // Only the exemption's own read selects this column, so the other signals stay readable.
    const rename = (from: string, to: string) =>
      db.$executeRawUnsafe(`ALTER TABLE "UserSettings" RENAME COLUMN "${from}" TO "${to}"`);
    await rename('workflowDisabledGlobally', 'broken');
    try {
      await expectReported();
    } finally {
      await rename('broken', 'workflowDisabledGlobally');
    }
    expect(warnings.join('\n')).toContain('parked candidates unreadable');
  });
});
