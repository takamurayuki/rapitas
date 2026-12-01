/**
 * parked-item.recheck-peers.test
 *
 * Task 1600: a task parked by the implementer re-check may only come back when
 * none of its opponents is still "active" by the SAME definition the re-check
 * uses — the theme's slots plus every other theme's unparked active item on the
 * repository. Reading only ThemeAutoRun would release it while the opponent
 * still sits queued in another theme, and the re-check would hold it again.
 */
import { describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import {
  isParkedItemStillHeld,
  loadRecheckPeerTaskIds,
  parkQueueItem,
  readParkedItems,
  unparkQueueItem,
  type ParkedItem,
} from '../parked-item';
import { buildParkResult, type ParkMark } from '../parked-mark';
import { fakeParkDb, type FakeQueueItem } from './fake-park-db.test-support';
import { runningRow } from './fake-theme-auto-run.test-support';

const mark = (over: Partial<ParkMark> = {}): ParkMark => ({
  kind: 'recheck',
  peerTaskIds: [7],
  peerPrNumbers: [],
  files: ['a/b.ts'],
  since: '2026-11-28T11:00:00.000Z',
  until: null,
  reason: 'test',
  ...over,
});

const parked = (m: ParkMark = mark()): ParkedItem => ({
  id: 100,
  taskId: 10,
  themeId: 1,
  result: buildParkResult(m),
  mark: m,
});

const asPrisma = (db: ReturnType<typeof fakeParkDb>) => db.prisma as unknown as PrismaClient;

describe('recheck park — opponents read like the re-check reads them', () => {
  test('opponent out of every slot but still queued in another theme → still held', async () => {
    const db = fakeParkDb({
      items: [{ id: 1, taskId: 7, themeId: 49, status: 'queued', result: null }],
    });
    expect(await isParkedItemStillHeld(asPrisma(db), parked())).toBe(true);
  });

  test('opponent finished (no slot, no active item anywhere) → released', async () => {
    const db = fakeParkDb({
      items: [{ id: 1, taskId: 7, themeId: 49, status: 'completed', result: null }],
    });
    expect(await isParkedItemStillHeld(asPrisma(db), parked())).toBe(false);
  });

  test('opponent itself parked → released (no mutual deadlock)', async () => {
    const other = buildParkResult(mark({ peerTaskIds: [10] }));
    const db = fakeParkDb({
      items: [{ id: 1, taskId: 7, themeId: 49, status: 'queued', result: other }],
    });
    expect(await isParkedItemStillHeld(asPrisma(db), parked())).toBe(false);
  });

  test('opponent in the own theme slot → still held', async () => {
    const db = fakeParkDb({
      runs: [runningRow({ themeId: 1, currentTaskId: 7, companionTasksJson: '[]' })],
      items: [],
    });
    expect(await isParkedItemStillHeld(asPrisma(db), parked())).toBe(true);
    expect([...(await loadRecheckPeerTaskIds(asPrisma(db), 1))]).toEqual([7]);
  });

  test('running set unreadable (read throws) → still held', async () => {
    const db = fakeParkDb({ items: [], slotReadFails: true });
    expect(await isParkedItemStillHeld(asPrisma(db), parked())).toBe(true);
  });

  test.each(['theme', 'themeAutoRun', 'workflowQueueItem'] as const)(
    '他テーマの%s照会が失敗したら待機を維持する',
    async (model) => {
      const db = fakeParkDb({ items: [] });
      db.prisma[model].findMany = async () => {
        throw new Error('相手照会失敗');
      };
      expect(await isParkedItemStillHeld(asPrisma(db), parked())).toBe(true);
    },
  );
});

describe('overlap / dependency inputs', () => {
  const overlap = mark({
    kind: 'overlap',
    peerPrNumbers: [42],
    until: '2999-01-01T00:00:00.000Z',
  });

  test('overlap: held while the PR is open, released once it is not', async () => {
    const open = fakeParkDb({ items: [], openPrs: [42] });
    expect(await isParkedItemStillHeld(asPrisma(open), parked(overlap))).toBe(true);
    const merged = fakeParkDb({ items: [], openPrs: [] });
    expect(await isParkedItemStillHeld(asPrisma(merged), parked(overlap))).toBe(false);
  });

  test('dependency: held while a prerequisite is open; a read error keeps it held', async () => {
    const dep = parked(mark({ kind: 'dependency', peerTaskIds: [3] }));
    const p = asPrisma(fakeParkDb({ items: [] }));
    expect(await isParkedItemStillHeld(p, dep, { openPrerequisiteCount: async () => 1 })).toBe(
      true,
    );
    expect(await isParkedItemStillHeld(p, dep, { openPrerequisiteCount: async () => 0 })).toBe(
      false,
    );
    const failing = async () => Promise.reject(new Error('db'));
    expect(await isParkedItemStillHeld(p, dep, { openPrerequisiteCount: failing })).toBe(true);
  });
});

describe('park / unpark compare-and-set', () => {
  test('park writes the mark only from the allowed statuses; unpark clears it once', async () => {
    const items: FakeQueueItem[] = [
      { id: 100, taskId: 10, themeId: 1, status: 'running', result: null },
    ];
    const p = asPrisma(fakeParkDb({ items }));
    const queuedOnly = { itemId: 100, taskId: 10, mark: mark(), fromStatuses: ['queued'] };
    expect(await parkQueueItem(p, queuedOnly)).toBeNull();
    const raw = await parkQueueItem(p, { ...queuedOnly, fromStatuses: ['running'] });
    expect(raw).not.toBeNull();
    expect(items[0]).toMatchObject({ status: 'queued', result: raw });
    const [read] = await readParkedItems(p, [10]);
    expect(read?.mark).toEqual(mark());
    expect(await unparkQueueItem(p, read!)).toBe(true);
    expect(items[0]!.result).toBeNull();
    expect(await unparkQueueItem(p, read!)).toBe(false);
  });

  test('a cancelled item is not parked', async () => {
    const items: FakeQueueItem[] = [
      { id: 100, taskId: 10, themeId: 1, status: 'cancelled', result: null },
    ];
    const raw = await parkQueueItem(asPrisma(fakeParkDb({ items })), {
      itemId: 100,
      taskId: 10,
      mark: mark(),
      fromStatuses: ['queued', 'running'],
    });
    expect(raw).toBeNull();
    expect(items[0]!.status).toBe('cancelled');
  });
});
