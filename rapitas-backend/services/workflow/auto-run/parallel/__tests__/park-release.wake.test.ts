/**
 * park-release.wake.test
 *
 * Wake behaviour of parkAndReleaseSlot through the real releaseThemeSlot CAS:
 * a committed operator release wakes exactly once, a rolled-back one never
 * (even after the old 1 s deferred delay), and the system path wakes once via its plain client.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { parkAndReleaseSlot } from '../park-release';
import { onAutoRunWake, resetAutoRunWake } from '../../wake/auto-run-wake';
import type { ParkMark } from '../parked-mark';
import { fakeParkDb } from './fake-park-db.test-support';
import { runningRow } from './fake-theme-auto-run.test-support';

const mark: ParkMark = {
  kind: 'operator',
  peerTaskIds: [],
  peerPrNumbers: [],
  files: [],
  since: '2026-11-28T11:24:00.000Z',
  until: null,
  reason: 'test',
};
const input = (over: Record<string, unknown> = {}) =>
  ({
    taskId: 20,
    themeId: 1,
    itemId: 200,
    workflowStatus: 'plan_approved',
    mark,
    fromStatuses: ['queued'],
    actor: 'user',
    ...over,
  }) as never;

function setup(failTransition = false) {
  const db = fakeParkDb({
    runs: [runningRow({ themeId: 1, currentTaskId: 20, companionTasksJson: '[]' })],
    items: [{ id: 200, taskId: 20, themeId: 1, status: 'queued', result: null }],
  });
  if (failTransition) {
    (db.prisma.workflowTransition as { create: unknown }).create = async () => {
      throw new Error('write failed');
    };
  }
  let wakes = 0;
  onAutoRunWake(() => void wakes++);
  const run = (over: Record<string, unknown> = {}) =>
    parkAndReleaseSlot(db.prisma as unknown as PrismaClient, input(over), {
      afterRelease: () => {},
    });
  return { db, run, wakes: () => wakes };
}

afterEach(() => resetAutoRunWake());

describe('parkAndReleaseSlot wake', () => {
  test('operator commit wakes exactly once, and not again after the old delay', async () => {
    const { db, run, wakes } = setup();
    expect(await run()).toBe('parked');
    expect(db.runs[0]!.currentTaskId).toBeNull();
    expect(wakes()).toBe(1);
    await new Promise((r) => setTimeout(r, 1_200));
    expect(wakes()).toBe(1);
  });

  test('operator rollback (transition write fails) never wakes, even past 1 s', async () => {
    const { db, run, wakes } = setup(true);
    await expect(run()).rejects.toThrow('write failed');
    expect(db.runs[0]!.currentTaskId).toBe(20);
    await new Promise((r) => setTimeout(r, 1_200));
    expect(wakes()).toBe(0);
  });

  test('operator path for a task in no slot (not_member) does not wake', async () => {
    const { run, wakes } = setup();
    expect(await run({ taskId: 20, themeId: 2 })).not.toBe('parked');
    expect(wakes()).toBe(0);
  });

  test('system path (plain client with $transaction) wakes once, not twice', async () => {
    const { run, wakes } = setup();
    expect(await run({ actor: 'system', fromStatuses: ['queued'] })).toBe('parked');
    expect(wakes()).toBe(1);
  });
});
