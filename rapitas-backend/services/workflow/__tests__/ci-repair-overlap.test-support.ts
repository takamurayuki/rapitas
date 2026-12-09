/**
 * ci-repair-overlap.test-support
 *
 * Task 1877: the shape of tasks 1799 and 1866 on a real SQLite queue — a head that
 * keeps running and a companion CI repair that is held for overlapping it. Uses
 * only modules that predate the task, so the reproduction fails for the right
 * reason on the base commit.
 */
import { expect } from 'bun:test';
import {
  PHASE,
  db,
  itemRow,
  pg,
  queue,
  runClaimed,
  type Fixture,
} from './dependency-wait.test-support';
import type { WorkflowAdvanceResult } from '../workflow-types';

const { enqueueAutoRunCiRepair } = await import('../auto-run/ci-wait/ci-repair-admission');

let seeded = 0;

/** `fixture.prerequisiteId` is a ready, unrelated task of the same theme. */
export interface OverlapFixture extends Fixture {
  /** The running head the repair overlaps (task 1866). */
  peerId: number;
  peerItemId: number;
}

async function seedTheme() {
  const { id: themeId } = await db.theme.create({
    data: { name: `重なりの検証 ${++seeded}` },
  });
  const peer = await db.task.create({
    data: { themeId, title: '先頭 1866', status: 'in-progress', workflowStatus: 'in_progress' },
  });
  const repair = await db.task.create({
    data: { themeId, title: '修正 1799', status: 'in-progress', workflowStatus: 'verify_done' },
  });
  const ready = await db.task.create({
    data: { themeId, title: 'すぐ始められる 1870', status: 'todo' },
  });
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: peer.id },
  });
  const peerItem = await db.workflowQueueItem.create({
    data: {
      themeId,
      taskId: peer.id,
      status: 'running',
      currentPhase: 'in_progress',
      startedAt: new Date(),
    },
  });
  return {
    themeId,
    taskId: repair.id,
    prerequisiteId: ready.id,
    peerId: peer.id,
    peerItemId: peerItem.id,
  };
}

/** Global and per-theme limits of two slots, as in the incident. */
export async function allowTwoSlots(): Promise<void> {
  queue.setMaxConcurrency(2);
  const settings = {
    autoRunMaxConcurrency: 2,
    autoRunMaxConcurrencyPerTheme: 2,
  };
  const row = await db.userSettings.findFirst();
  if (row) await db.userSettings.update({ where: { id: row.id }, data: settings });
  else await db.userSettings.create({ data: settings });
}

/** A theme with a running head and an admitted-but-unclaimed CI repair. */
export async function seedRepair(): Promise<OverlapFixture> {
  await allowTwoSlots();
  const base = await seedTheme();
  await enqueueAutoRunCiRepair(pg, base.taskId, base.themeId, PHASE, 1, {
    attempt: 1,
    headSha: 'a'.repeat(40),
  });
  const item = await db.workflowQueueItem.findFirstOrThrow({ where: { taskId: base.taskId } });
  return { ...base, itemId: item.id };
}

export const recheckHold = (peerId: number): WorkflowAdvanceResult => ({
  success: true,
  skipped: true,
  role: 'implementer',
  status: PHASE,
  held: `parallel re-check waits on task ${peerId} (import_relation)`,
  holdKind: 'recheck',
  holdPeerTaskIds: [peerId],
});

export const overlapHold = (prNumber: number): WorkflowAdvanceResult => ({
  success: true,
  skipped: true,
  role: 'implementer',
  status: PHASE,
  held: `open auto-PR still changes #${prNumber}`,
  holdKind: 'overlap',
  holdPeerPrNumbers: [prNumber],
  holdUntil: new Date(Date.now() + 30 * 60_000).toISOString(),
});

/** Claim the repair the production way and settle it with a hold. */
export async function holdClaimed(fixture: Fixture, result: WorkflowAdvanceResult): Promise<void> {
  const item = await queue.dequeue();
  expect(item?.id).toBe(fixture.itemId);
  await runClaimed(fixture, item!, async () => result);
}

export const members = async (themeId: number): Promise<number[]> => {
  const run = await db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
  const companions = JSON.parse(run.companionTasksJson ?? '[]') as Array<{ taskId: number }>;
  return [run.currentTaskId, ...companions.map((c) => c.taskId)].filter(
    (id): id is number => id != null,
  );
};

export const storedResult = async (itemId: number): Promise<string> =>
  (await itemRow(itemId)).result ?? '';

/** The head (task 1866) ends: its item completes and its slot is freed. */
export async function finishPeer(fixture: OverlapFixture): Promise<void> {
  await db.workflowQueueItem.update({
    where: { id: fixture.peerItemId },
    data: { status: 'completed', completedAt: new Date() },
  });
  await db.task.update({
    where: { id: fixture.peerId },
    data: { status: 'done', workflowStatus: 'completed' },
  });
  await db.themeAutoRun.updateMany({
    where: { themeId: fixture.themeId },
    data: { currentTaskId: null, companionTasksJson: null },
  });
}
