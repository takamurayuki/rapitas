/**
 * wall-clock-repeat-halt.runner.test
 *
 * Runner-level replay of task 1715 on a real SQLite file: each role's two wall-clock
 * timeouts in a row, the phase-timeout (thrown) path, and the runs that cut the streak.
 * NOTE: imports only modules that exist on the base commit, and spells reasons and causes
 * as strings, so on the base commit it fails on behaviour (re-queued twice), not on import.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import type { WorkflowStatus } from './workflow-types';

let db: PrismaClient;
let dir: string;
// The minimal Task table lacks most columns, so a row-returning update is narrowed to the id.
// `$transaction` is hidden so the queue guard writes through the double.
const taskModel = new Proxy(
  {},
  {
    get: (_t, key) => {
      const model = (db as unknown as { task: Record<string, unknown> }).task;
      if (key !== 'update') return model[key as string];
      return (args: Record<string, unknown>) =>
        (model.update as (a: unknown) => unknown)({ select: { id: true }, ...args });
    },
  },
);
const proxy = new Proxy(
  {},
  {
    get: (_t, key) => {
      if (key === '$transaction') return undefined;
      return key === 'task' ? taskModel : (db as unknown as Record<string, unknown>)[key as string];
    },
  },
);
mock.module('../../config/database', () => ({
  prisma: proxy,
  ensureDatabaseConnection: async () => {},
}));
const logger = await import('../../config/logger');
mock.module('../../config', () => ({ ...logger, prisma: proxy }));
mock.module('../agents/stop-task-agents', () => ({ stopTaskAgents: async () => {} }));

const { settleHeldOrFailedAdvance } = await import('./workflow-runner-hold-result');
const { settleItemError } = await import('./workflow-runner-item-errors');
const { resolveInflightHaltReason } = await import('./workflow-runner-halt-guard');
const { reconcileTaskStatusBeforeRun } = await import('./workflow-orchestrator-context');

const REASON = 'repeated_wall_clock_timeout';
const TIMEOUT = 'Execution exceeded its wall-clock timeout; partial work was preserved.';
const PHASE_TIMEOUT = 'Phase execution timeout for task 1 (30 minutes)';
const client = () => db as unknown as PostgresClient;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rapitas-wallclock-runner-'));
  db = new PrismaClient({
    datasources: { db: { url: `file:${join(dir, 'test.db').replaceAll('\\', '/')}` } },
  });
  for (const sql of [
    'CREATE TABLE Task (workspaceId INTEGER, id INTEGER PRIMARY KEY, parentId INTEGER, title TEXT, status TEXT, workflowStatus TEXT, themeId INTEGER, haltReason TEXT, haltedAt DATETIME, resumeCondition TEXT, updatedAt DATETIME)',
    'CREATE TABLE WorkflowTransition (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER, fromStatus TEXT, toStatus TEXT, actor TEXT, cause TEXT, phase TEXT, executionId INTEGER, sessionId INTEGER, metadata TEXT DEFAULT "{}", invariantViolation BOOLEAN DEFAULT 0, invariantMessage TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
    'CREATE TABLE WorkflowFile (workspaceId INTEGER, id INTEGER PRIMARY KEY, taskId INTEGER, fileType TEXT)',
    'CREATE TABLE Notification (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, title TEXT, message TEXT, link TEXT, isRead BOOLEAN DEFAULT 0, readAt DATETIME, metadata TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
  ])
    await db.$executeRawUnsafe(sql);
});

afterEach(async () => {
  await db?.$disconnect();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function seed(workflowStatus: string) {
  await db.$executeRawUnsafe(
    "INSERT INTO Task (id, title, status, workflowStatus, themeId, updatedAt) VALUES (1, 't', 'todo', ?, 7, ?)",
    workflowStatus,
    Date.now() - 60_000,
  );
}

function queueDouble() {
  const calls = { retry: 0, statuses: [] as string[], events: [] as string[] };
  const queue = {
    retryIfPossible: async () => {
      calls.retry += 1;
      return 'retried' as const;
    },
    updateStatus: async (_id: number, status: string) => {
      calls.statuses.push(status);
      return true;
    },
  };
  return { calls, queue };
}

const item = () => ({ id: 5, taskId: 1, startedAt: new Date(Date.now() - 28 * 60000) }) as never;

function harness() {
  const { calls, queue } = queueDouble();
  const settle = (phase: string, result: Record<string, unknown>) =>
    settleHeldOrFailedAdvance(
      { queue: queue as never, item: item(), currentStatus: phase, broadcast: () => {} },
      result as never,
      { prisma: client() },
    );
  const fail = (phase: string, error: string) =>
    settle(phase, { success: false, error, output: 'last output' });
  const throwError = (phase: string, message: string) =>
    settleItemError(
      {
        queue: {
          retryIfPossible: async () => {
            calls.retry += 1;
            return true;
          },
          updateStatus: async (_id: number, status: string) => {
            calls.statuses.push(status);
          },
        },
        broadcastItemUpdate: (_i: number, _t: number, event: string) => {
          calls.events.push(event);
        },
      } as never,
      item(),
      { currentPhase: phase } as never,
      new Error(message),
    );
  return { calls, settle, fail, throwError };
}

// Absent on the base commit (see the file header), hence the guarded import.
const phaseClock = await import('./phase-clock-signal').catch(() => null);
/** A verifier that started (task 1860: the phase limit counts from there) and never ends. */
function startedAndHung(taskId: number): Promise<never> {
  phaseClock?.notifyAgentStarting(taskId);
  return new Promise<never>(() => {});
}

/** Race timers on a hand-advanced clock counted in minutes. */
function minuteClock() {
  let now = 0;
  const live = new Set<{ at: number; fn: () => void }>();
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const timer = { at: now + ms / 60_000, fn };
        live.add(timer);
        return timer;
      },
      clearTimeout: (timer: unknown) => void live.delete(timer as { at: number; fn: () => void }),
    },
    advanceTo(minute: number) {
      for (const timer of [...live].sort((a, b) => a.at - b.at)) {
        if (timer.at > minute || !live.delete(timer)) continue;
        now = timer.at;
        timer.fn();
      }
      now = minute;
    },
  };
}

const haltReason = async () =>
  (
    await db.$queryRawUnsafe<Array<{ haltReason: string | null }>>(
      'SELECT haltReason FROM Task WHERE id = 1',
    )
  )[0].haltReason;

const notices = () =>
  db.$queryRawUnsafe<Array<{ message: string }>>('SELECT message FROM Notification');

async function expectHalted(calls: { retry: number }, phase: string) {
  expect(calls.retry).toBe(1);
  expect(await haltReason()).toBe(REASON);
  const rows = await db.$queryRawUnsafe<Array<{ cause: string }>>(
    "SELECT cause FROM WorkflowTransition WHERE cause = 'wall_clock_repeat_halted'",
  );
  expect(rows).toHaveLength(1);
  const sent = await notices();
  expect(sent).toHaveLength(1);
  expect(sent[0].message).toContain(phase);
  expect(sent[0].message).toContain('2回');
  expect(await resolveInflightHaltReason(1, phase)).toBe(REASON);
}

describe('two timeouts in a row halt the task, per role', () => {
  for (const [role, phase] of [
    ['researcher', 'draft'],
    ['planner', 'research_done'],
    ['implementer', 'plan_approved'],
    ['verifier', 'in_progress'],
  ]) {
    test(`${role} (${phase})`, async () => {
      await seed(phase);
      const { calls, fail } = harness();
      for (let run = 0; run < 2; run++) {
        // The real pre-run status write each role goes through.
        await reconcileTaskStatusBeforeRun(1, phase as WorkflowStatus);
        await fail(phase, TIMEOUT);
      }
      await expectHalted(calls, phase);
    });
  }

  test('the runner phase timeout (thrown path) halts on the second', async () => {
    await seed('in_progress');
    const { calls, throwError } = harness();
    await throwError('in_progress', PHASE_TIMEOUT);
    expect(calls.retry).toBe(1);
    await throwError('in_progress', PHASE_TIMEOUT);
    await expectHalted(calls, 'in_progress');
    expect(calls.statuses).toEqual(['cancelled']);
    expect(calls.events.at(-1)).toBe('execution_failed');
  });

  // Task 1803: a run cut off BEFORE verify.md was saved still counts toward the halt.
  test('a real in_progress race with no verify.md save halts on the second timeout', async () => {
    await seed('in_progress');
    const { calls, throwError } = harness();
    const { raceWorkflowAdvance } = await import('./workflow-runner-item-helpers');
    const race = raceWorkflowAdvance as (...args: unknown[]) => Promise<unknown>;
    for (let run = 0; run < 2; run++) {
      const hung = { advanceWorkflow: startedAndHung };
      const error = await race(hung, 1, 5, { phase: 'in_progress' }).catch((err: Error) => err);
      expect(error).toBeInstanceOf(Error);
      await throwError('in_progress', (error as Error).message);
    }
    await expectHalted(calls, 'in_progress');
  });

  // Task 1803: once verify.md is saved, running past the limits records no timeout.
  for (const savedAt of [5, 25, 29, null]) {
    const name = savedAt === null ? 'no save (control)' : `verify.md saved at minute ${savedAt}`;
    test(`timeout records after a 30 minute in_progress run: ${name}`, async () => {
      await seed('in_progress');
      const { throwError } = harness();
      const { raceWorkflowAdvance } = await import('./workflow-runner-item-helpers');
      const race = raceWorkflowAdvance as (...args: unknown[]) => Promise<object>;
      const clock = minuteClock();
      const hung = { advanceWorkflow: startedAndHung };
      const outcome = race(hung, 1, 30 * 60_000, { phase: 'in_progress', timers: clock.timers })
        // What the runner does with each end of the race.
        .then(
          async (result) => {
            const wait = await import('./verify-post-save-wait');
            expect(wait.isPostSaveRelease(result as never)).toBe(true);
            await wait.settlePostSaveRelease({
              queue: { updateStatus: async () => true },
              item: { id: 5, taskId: 1 },
              phase: 'in_progress',
              result: result as never,
              broadcast: () => {},
              prisma: client(),
            });
            wait.resetPostSaveWait();
          },
          (err: Error) => throwError('in_progress', err.message),
        );
      if (savedAt !== null) {
        clock.advanceTo(savedAt);
        (await import('./verify-post-save-wait')).notifyVerifySaved(1);
      }
      clock.advanceTo(savedAt === null ? 30 : savedAt + 15);
      await outcome;
      const rows = await db.$queryRawUnsafe<unknown[]>(
        "SELECT id FROM WorkflowTransition WHERE cause = 'wall_clock_timeout'",
      );
      expect(rows).toHaveLength(savedAt === null ? 1 : 0);
      expect(await haltReason()).toBeNull();
    });
  }

  test('rollback rows (same status or backwards) do not cut the streak', async () => {
    await seed('in_progress');
    const { calls, fail } = harness();
    await fail('in_progress', TIMEOUT);
    await db.$executeRawUnsafe(
      "INSERT INTO WorkflowTransition (taskId, fromStatus, toStatus, actor, cause) VALUES (1, 'in_progress', 'in_progress', 'system', 'stop_rollback'), (1, 'in_progress', 'plan_approved', 'system', 'verify_repair')",
    );
    await fail('in_progress', TIMEOUT);
    await expectHalted(calls, 'in_progress');
  });
});

describe('a different outcome between two timeouts cuts the streak', () => {
  async function expectRetriedTwice(between: (h: ReturnType<typeof harness>) => Promise<unknown>) {
    await seed('in_progress');
    const h = harness();
    await h.fail('in_progress', TIMEOUT);
    await between(h);
    await h.fail('in_progress', TIMEOUT);
    expect(await haltReason()).toBeNull();
    expect(await notices()).toHaveLength(0);
    return h.calls;
  }

  test('a successful result (also how a question pause arrives)', async () => {
    const calls = await expectRetriedTwice(async (h) => {
      expect(await h.settle('in_progress', { success: true })).toBe(false);
      await h.settle('in_progress', { success: true });
    });
    expect(calls.retry).toBe(2);
    const resets = await db.$queryRawUnsafe<unknown[]>(
      "SELECT id FROM WorkflowTransition WHERE cause = 'wall_clock_streak_reset'",
    );
    expect(resets).toHaveLength(1); // a second success has nothing left to cut
  });

  test('a phase completed outside the runner', async () => {
    await expectRetriedTwice(() =>
      db.$executeRawUnsafe(
        "INSERT INTO WorkflowTransition (taskId, fromStatus, toStatus, actor, cause) VALUES (1, 'in_progress', 'verify_done', 'verifier', 'phase_completed:verifier')",
      ),
    );
  });

  test('a command failure result', async () => {
    const calls = await expectRetriedTwice((h) => h.fail('in_progress', 'Command failed'));
    expect(calls.retry).toBe(3);
  });

  test('a thrown non-timeout error', async () => {
    const calls = await expectRetriedTwice((h) => h.throwError('in_progress', 'spawn ENOENT'));
    expect(calls.retry).toBe(3);
  });

  test('a skipped advance does not cut it', async () => {
    await seed('in_progress');
    const h = harness();
    await h.fail('in_progress', TIMEOUT);
    await h.settle('in_progress', { success: false, skipped: true });
    await h.fail('in_progress', TIMEOUT);
    expect(await haltReason()).toBe(REASON);
  });
});
