/**
 * ci-wait-acceptance.test
 *
 * Task 1554 verifier findings F1-F6 as repository tests: CI-wait PR files exclude
 * in-progress candidates and unreadable diffs; the reservation CAS pins `enabled`;
 * `requested` neither shows as paused nor notifies; a persisted `parked` record
 * survives a restart; the yielded task resumes once the repair's implementer is over.
 * Run on its own: bun's mock.module is process-global.
 */
import { test, expect, mock, beforeEach } from 'bun:test';
import { selectNextTask } from '../../auto-run-selection';
import { withCiWaitPrFiles } from '../ci-wait-overlap-guard';
import { reserveThemeSlot } from '../../parallel/theme-slot-reservation';
import { fakePrisma, seedRedCi, A, B, T0, THEME } from './ci-repair-fake-db.test-support';
import {
  setPreemptMark,
  __resetPreemptMarksForTests,
  getPreemptMark,
} from '../ci-repair-preempt-state';
import { isPreemptedForCiRepair } from '../ci-wait-status';
import { shouldHoldCiRepairDequeue } from '../ci-repair-dequeue-gate';

const events: unknown[][] = [];
mock.module('../../../../observability', () => ({
  logCycleEvent: (...a: unknown[]) => events.push(a),
}));
const { admitCiRepairs, __resetAdmissionLogForTests } = await import('../ci-repair-admission');

beforeEach(() => {
  __resetPreemptMarksForTests();
  __resetAdmissionLogForTests();
  events.length = 0;
});

const file = 'src/shared.ts';
function selectionDb(status = 'in-progress') {
  return {
    userSettings: {
      findFirst: async () => ({ workflowDisabledGlobally: false, autoRunMaxConcurrency: 2 }),
    },
    task: {
      findMany: async () => [
        {
          id: B,
          status,
          workflowStatus: 'plan_approved',
          priority: 'medium',
          createdAt: new Date(),
        },
      ],
    },
    workflowQueueItem: { count: async () => 0, findMany: async () => [] },
  } as never;
}
const admitDeps = (notify: () => Promise<void> = async () => {}) => ({
  now: () => T0,
  globalLimit: async () => 1,
  themeLimit: async () => 1,
  notifyPreempted: notify,
});

test('F1: an in-progress candidate overlapping the CI-wait PR is not selected', async () => {
  const r = await selectNextTask(selectionDb(), THEME, 'priority', [], 0, null, {
    openPrFiles: [file],
    ciWaitPrFiles: [file],
    getPlanFiles: async () => [file],
  });
  expect(r.found).toBe(false);
});

test('F1: an in-progress candidate that does not overlap is still selected', async () => {
  const r = await selectNextTask(selectionDb(), THEME, 'priority', [], 0, null, {
    openPrFiles: [file],
    ciWaitPrFiles: [file],
    getPlanFiles: async () => ['src/other.ts'],
  });
  expect(r.found).toBe(true);
});

test('F1: an unreadable CI-wait PR diff is not read as no files', async () => {
  const ctx = await withCiWaitPrFiles(
    {} as never,
    { openPrFiles: [file], getPlanFiles: async () => [file] },
    [{ prNumber: 1, linkedTaskId: A }],
    {
      isAwaitingCi: async () => true,
      changedFiles: async () => {
        throw new Error('gh unavailable');
      },
      cwd: async () => '/repo',
    },
    THEME,
  );
  const r = await selectNextTask(selectionDb('todo'), THEME, 'priority', [], 0, null, ctx);
  expect(r.found).toBe(false);
});

test('F2: a reservation whose row was disabled between read and CAS is refused', async () => {
  const db = seedRedCi();
  const p = fakePrisma(db);
  const write = p.themeAutoRun.updateMany;
  p.themeAutoRun.updateMany = async (args: never) => {
    db.row.enabled = false;
    return write(args);
  };
  expect(await reserveThemeSlot(p, THEME, A, T0, 2)).not.toBe('reserved');
});

test('F6: a requested yield still shows as running, not paused', () => {
  setPreemptMark(B, { repairTaskId: A, themeId: THEME, requestedAt: T0, state: 'requested' });
  expect(isPreemptedForCiRepair(B)).toBe(false);
  setPreemptMark(B, { repairTaskId: A, themeId: THEME, requestedAt: T0, state: 'parked' });
  expect(isPreemptedForCiRepair(B)).toBe(true);
});

test('F6: no notification while the boundary is only awaited; exactly one once parked', async () => {
  const db = seedRedCi();
  const notify = mock(async () => {});
  await admitCiRepairs(fakePrisma(db), THEME, admitDeps(notify));
  expect(getPreemptMark(B)?.state).toBe('requested');
  expect(notify).toHaveBeenCalledTimes(0);
  setPreemptMark(B, { ...getPreemptMark(B)!, state: 'parked' });
  await admitCiRepairs(fakePrisma(db), THEME, admitDeps(notify));
  await admitCiRepairs(fakePrisma(db), THEME, admitDeps(notify));
  expect(notify).toHaveBeenCalledTimes(1);
});

test('F3: a persisted parked record holds B after the in-memory marks are lost', async () => {
  const db = seedRedCi();
  db.items[0]!.status = 'queued';
  db.items[1]!.status = 'running';
  Object.assign(db.items[0]!, {
    result: JSON.stringify({
      ciRepairYield: {
        repairTaskId: A,
        repairQueueItemId: 11,
        queueItemId: 10,
        state: 'parked',
        phase: 'in_progress',
      },
    }),
  });
  __resetPreemptMarksForTests();
  expect(await shouldHoldCiRepairDequeue(fakePrisma(db), { ...db.items[0]!, priority: 50 })).toBe(
    true,
  );
});

test('F3: a stale persisted record of another repair item does not hold B', async () => {
  const db = seedRedCi();
  db.items[0]!.status = 'queued';
  db.items[1]!.status = 'running';
  Object.assign(db.items[0]!, {
    result: JSON.stringify({
      ciRepairYield: { repairTaskId: A, repairQueueItemId: 5, state: 'parked' },
    }),
  });
  expect(await shouldHoldCiRepairDequeue(fakePrisma(db), { ...db.items[0]!, priority: 50 })).toBe(
    false,
  );
});

test('R4: once the repair implementer is over, B resumes without waiting for the re-verify', async () => {
  const db = seedRedCi();
  db.items[0]!.status = 'queued';
  db.items[1]!.status = 'running';
  Object.assign(db.items[1]!, {
    currentPhase: 'verify',
    result: JSON.stringify({ ciRepairContinuation: { phase: 'verify' } }),
  });
  setPreemptMark(B, { repairTaskId: A, themeId: THEME, requestedAt: T0, state: 'parked' });
  await admitCiRepairs(fakePrisma(db), THEME, admitDeps());
  expect(await shouldHoldCiRepairDequeue(fakePrisma(db), { ...db.items[0]!, priority: 50 })).toBe(
    false,
  );
});
