/**
 * slot-gate.test
 *
 * Task 1574: the theme-slot requirement before the implementer, run through
 * guardParallelRecheck with the real pair judge — which tasks it applies to,
 * queueing with the themeId, the parallel judgement of a 2nd task (opponent
 * and reason in the transition metadata and the cycle log), failed reads, and
 * that two held tasks never wait on each other.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../../../config/logger', () => ({
  logger: noop,
  createLogger: () => noop,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
// Mode settings fall back to the built-in defaults instead of opening a real database.
mock.module('../../../../../../config/database', () => ({ prisma: {} }));
const events: Array<Record<string, unknown>> = [];
mock.module('../../../../../observability', () => ({
  logCycleEvent: (_evt: string, fields: Record<string, unknown>) => events.push(fields),
}));

const { makeSlotWorld, plan } = await import('./slot-fake.test-support');
const { guardParallelRecheck } = await import('../../recheck/recheck-gate');
const { resetRecheckHoldState, isParallelRecheckHeld } =
  await import('../../recheck/recheck-state');
const { resolveThemeSlot, isAwaitingThemeSlot } = await import('../theme-slot-policy');
const { noteAwaitingSlot } = await import('../slot-gate');

let w: ReturnType<typeof makeSlotWorld>;
const run = (taskId = 20, cwd: string | null = null) =>
  guardParallelRecheck(
    taskId,
    { role: 'implementer', nextStatus: 'in_progress' } as never,
    { themeId: 1, theme: { workingDirectory: cwd } },
    'plan_approved' as never,
    'standard',
    w.deps,
  );
const meta = (taskId = 20) => w.rows(taskId, 'parallel_recheck_held');

beforeEach(() => {
  events.length = 0;
  resetRecheckHoldState();
  w = makeSlotWorld();
});

describe('which tasks need a slot', () => {
  test('no theme, no auto-run row or disabled auto-run → not required', async () => {
    w.themeId[20] = null;
    expect((await resolveThemeSlot(w.prisma, 20)).kind).toBe('not_required');
    w.themeId[20] = 1;
    w.run = null;
    expect((await resolveThemeSlot(w.prisma, 20)).kind).toBe('not_required');
    w.run = { enabled: false, status: 'idle', currentTaskId: null, companionTasksJson: null };
    expect((await resolveThemeSlot(w.prisma, 20)).kind).toBe('not_required');
    expect(await run()).toEqual({ done: false });
    expect(w.enqueued).toEqual([]);
  });

  test('a paused theme with auto-run enabled still requires the slot', async () => {
    w.setRun(10, [], 'paused_user');
    expect((await resolveThemeSlot(w.prisma, 20)).kind).toBe('not_enrolled');
  });

  test('a subtask is enrolled while its parent holds a slot', async () => {
    w.parentId[20] = 10;
    expect((await resolveThemeSlot(w.prisma, 20)).kind).toBe('enrolled');
  });

  test('broken companion JSON: the head stays enrolled, others are unreadable', async () => {
    w.run!.companionTasksJson = '{broken';
    expect((await resolveThemeSlot(w.prisma, 10)).kind).toBe('enrolled');
    expect((await resolveThemeSlot(w.prisma, 20)).kind).toBe('unreadable');
  });

  test('only an implementer-phase task counts as waiting for a slot', async () => {
    w.setRun(10);
    expect(await isAwaitingThemeSlot(w.prisma, 20)).toBe(true);
    w.workflowStatus[20] = 'research_done';
    expect(await isAwaitingThemeSlot(w.prisma, 20)).toBe(false);
    w.fail.task = true;
    expect(await isAwaitingThemeSlot(w.prisma, 20)).toBe(false);
  });
});

describe('without a slot or a running item', () => {
  test('queues once with the themeId and records the opponent it would collide with', async () => {
    w.setRun(10);
    w.items = [];
    w.plans[20] = plan('src/alpha/a.ts');
    const r = await run();
    expect(r.done && r.result.held).toContain('task 10');
    await run();
    expect(w.enqueued).toEqual([{ taskId: 20, themeId: 1, priority: 50 }]);
    expect(meta()).toEqual([
      expect.objectContaining({ opponentTaskId: 10, reason: 'file_overlap', missing: 'slot' }),
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ task: 20, opponent: 10, reason: 'file_overlap' });
    // A missing slot is never exempt from the tenure wall.
    expect(isParallelRecheckHeld(20)).toBe(false);
  });

  test('an enqueue that reports "already in the queue" still holds', async () => {
    w.setRun(10);
    w.items = [];
    w.deps.enqueue = async () => {
      throw new Error('Task 20 is already in the queue (status: queued)');
    };
    expect((await run()).done).toBe(true);
  });

  test('tags a theme-less item and releases an approved waiting_approval item', async () => {
    w.setRun(10);
    w.items = [{ id: 5, taskId: 20, themeId: null, status: 'waiting_approval' }];
    await run();
    expect(w.items[0]!.themeId).toBe(1);
    expect(w.synced).toEqual([20]);
    expect(w.enqueued).toEqual([]);
  });

  test.each([
    ['task row', 'task'],
    ['theme row', 'themeRun'],
    ['running item', 'item'],
    ['running executions', 'executions'],
  ] as const)('a failed %s read holds instead of starting', async (_name, key) => {
    w.fail[key] = true;
    expect((await run()).done).toBe(true);
    expect(meta().map((m) => m.reason)).toEqual(['slot_state_unreadable']);
  });
});

describe('the parallel judgement of an enrolled 2nd task', () => {
  test('overlap with the head → held with opponent and files; head passes', async () => {
    w.plans[20] = plan('src/alpha/a.ts');
    expect((await run(20)).done).toBe(true);
    expect(meta()).toEqual([
      expect.objectContaining({
        opponentTaskId: 10,
        reason: 'file_overlap',
        files: ['src/alpha/a.ts'],
      }),
    ]);
    expect(events[0]).toMatchObject({ task: 20, opponent: 10, reason: 'file_overlap' });
    expect(isParallelRecheckHeld(20)).toBe(true);
    // The head never waits on a later task, so the two cannot block each other.
    expect(await run(10)).toEqual({ done: false });
  });

  test('planned files that import each other → held as import_relation', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'rapitas-slot-import-'));
    try {
      mkdirSync(join(cwd, 'src/one'), { recursive: true });
      mkdirSync(join(cwd, 'src/two'), { recursive: true });
      writeFileSync(join(cwd, 'src/one/a.ts'), "import { b } from '../two/b';\n");
      writeFileSync(join(cwd, 'src/two/b.ts'), 'export const b = 1;\n');
      w.plans[10] = plan('src/one/a.ts');
      w.plans[20] = plan('src/two/b.ts');
      expect((await run(20, cwd)).done).toBe(true);
      expect(meta()).toEqual([
        expect.objectContaining({ opponentTaskId: 10, reason: 'import_relation' }),
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('the head waits for a later member that is already implementing', async () => {
    w.plans[20] = plan('src/alpha/a.ts');
    w.implementing = [20];
    expect((await run(10)).done).toBe(true);
    expect(meta(10)[0]!.opponentTaskId).toBe(20);
  });

  test('an earlier member with an unconsumed mark is not waited on', async () => {
    w.setRun(30, [10, 20]);
    w.plans[30] = plan('src/gamma/c.ts');
    w.plans[20] = plan('src/alpha/a.ts');
    w.markPending(10);
    expect(await run(20)).toEqual({ done: false });
  });

  test('alone in the theme it starts without reading any plan', async () => {
    w.setRun(20);
    let reads = 0;
    w.deps.readArtifact = async () => {
      reads++;
      return null;
    };
    expect(await run()).toEqual({ done: false });
    expect(reads).toBe(0);
  });

  test('with an opponent and no planned files it is held', async () => {
    w.plans[20] = null;
    expect((await run()).done).toBe(true);
    expect(meta().map((m) => m.reason)).toEqual(['candidate_files_missing']);
  });

  test('a pass after a hold closes it, so the next hold is recorded again', async () => {
    w.plans[20] = plan('src/alpha/a.ts');
    await run();
    w.clock += 1000;
    w.plans[20] = plan('src/beta/b.ts');
    expect(await run()).toEqual({ done: false });
    expect(w.rows(20, 'parallel_recheck_passed')).toHaveLength(1);
    w.clock += 1000;
    w.plans[20] = plan('src/alpha/a.ts');
    await run();
    expect(meta()).toHaveLength(2);
  });
});

describe('state changing or unreadable during the judgement', () => {
  test('the slot is lost between the enrolment check and the set read → held', async () => {
    w.setRun(20);
    w.deps.readActiveSet = async () => {
      w.setRun(10);
      return { headTaskId: 10, companions: [], raw: null, readable: true };
    };
    const r = await run();
    expect(r.done).toBe(true);
    expect(meta()).toEqual([expect.objectContaining({ reason: 'not_enrolled', missing: 'slot' })]);
  });

  test('a failed repository-peer lookup holds instead of reading as no peers', async () => {
    w.themeId[30] = 2;
    w.implementing = [30];
    w.plans[30] = w.plans[20]!;
    w.deps.loadPeers = async () => [{ themeId: 2, taskId: 30 }];
    expect((await run()).done).toBe(true);
    resetRecheckHoldState();
    w.deps.loadPeers = async () => {
      throw new Error('peer lookup failed');
    };
    expect((await run()).done).toBe(true);
    expect(meta().map((m) => m.reason)).toContain('slot_state_unreadable');
  });

  test('the default peer lookup: a DB failure holds, a working read finds the peer', async () => {
    w.themeId[30] = 2;
    w.implementing = [30];
    w.plans[30] = w.plans[20]!;
    delete w.deps.loadPeers;
    let runsFail = false;
    Object.assign(w.prisma as object, {
      theme: {
        findUnique: async () => ({ workingDirectory: '/repo' }),
        findMany: async () => [
          { id: 1, workingDirectory: '/repo' },
          { id: 2, workingDirectory: '/repo' },
        ],
      },
    });
    const items = (w.prisma as { workflowQueueItem: Record<string, unknown> }).workflowQueueItem;
    items.findMany = async () => [];
    (w.prisma as { themeAutoRun: Record<string, unknown> }).themeAutoRun.findMany = async () => {
      if (runsFail) throw new Error('db down');
      return [{ themeId: 2, currentTaskId: 30, companionTasksJson: null }];
    };
    const ok = await run();
    expect(ok.done && ok.result.held).toContain('task 30');
    resetRecheckHoldState();
    runsFail = true;
    expect((await run()).done).toBe(true);
    expect(meta().map((m) => m.reason)).toContain('slot_state_unreadable');
  });
});

describe('a queue item the runner refuses', () => {
  test('the wait is recorded once', async () => {
    w.setRun(10);
    await noteAwaitingSlot(w.prisma, 20);
    await noteAwaitingSlot(w.prisma, 20);
    expect(meta()).toEqual([expect.objectContaining({ reason: 'not_enrolled', missing: 'slot' })]);
  });
});
