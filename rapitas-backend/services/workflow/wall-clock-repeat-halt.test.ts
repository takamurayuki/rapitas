/**
 * wall-clock-repeat-halt.test
 *
 * Real-SQLite tests for task 1715: two wall-clock timeouts in a row for the same
 * phase halt the task through settleHeldOrFailedAdvance instead of re-queuing a
 * third run. Covers the one-timeout, success-between, other-failure, release and
 * answer-release cases.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';

let db: PrismaClient;
let dir: string;
// The runner modules import the shared client; route it to the per-test SQLite file.
// NOTE: the minimal Task table has only the columns under test, so an update that returns the
// whole row would fail; the stand-in narrows it to the id (production code is untouched).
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
    get: (_t, key) =>
      key === 'task' ? taskModel : (db as unknown as Record<string, unknown>)[key as string],
  },
);
mock.module('../../config/database', () => ({
  prisma: proxy,
  ensureDatabaseConnection: async () => {},
}));
const logger = await import('../../config/logger');
mock.module('../../config', () => ({ ...logger, prisma: proxy }));

const { settleHeldOrFailedAdvance } = await import('./workflow-runner-hold-result');
const { resolveInflightHaltReason } = await import('./workflow-runner-halt-guard');
const { releaseTaskHalt, releaseHaltOnHumanAnswer } = await import('./halt-release');
const {
  WALL_CLOCK_REPEAT_HALT_REASON,
  WALL_CLOCK_TIMEOUT_CAUSE,
  isWallClockTimeoutError,
  handleWallClockTimeoutFailure,
} = await import('./wall-clock-repeat-halt');
const { breakWallClockStreak } = await import('./wall-clock-streak');
const { isHaltSideTransitionCause } = await import('./task-iteration-budget');

const TIMEOUT = 'Execution exceeded its wall-clock timeout; partial work was preserved.';
const client = () => db as unknown as PostgresClient;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rapitas-wallclock-test-'));
  db = new PrismaClient({
    datasources: { db: { url: `file:${join(dir, 'test.db').replaceAll('\\', '/')}` } },
  });
  for (const sql of [
    'CREATE TABLE Task (workspaceId INTEGER, id INTEGER PRIMARY KEY, title TEXT, status TEXT, workflowStatus TEXT, themeId INTEGER, haltReason TEXT, haltedAt DATETIME, resumeCondition TEXT, updatedAt DATETIME)',
    'CREATE TABLE WorkflowTransition (workspaceId INTEGER, id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER, fromStatus TEXT, toStatus TEXT, actor TEXT, cause TEXT, phase TEXT, executionId INTEGER, sessionId INTEGER, metadata TEXT DEFAULT "{}", invariantViolation BOOLEAN DEFAULT 0, invariantMessage TEXT, createdAt DATETIME DEFAULT CURRENT_TIMESTAMP)',
  ])
    await db.$executeRawUnsafe(sql);
  await db.$executeRawUnsafe(
    "INSERT INTO Task (id, title, status, workflowStatus, themeId, updatedAt) VALUES (1, 't', 'in-progress', 'in_progress', 7, ?)",
    Date.now() - 60_000,
  );
});

afterEach(async () => {
  await db?.$disconnect();
  if (dir) await rm(dir, { recursive: true, force: true });
});

function harness() {
  const calls = {
    retry: 0,
    statuses: [] as string[],
    notices: [] as Array<Record<string, unknown>>,
  };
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
  const fail = async (phase: string, error: string, output = `...last output of ${phase}`) =>
    settleHeldOrFailedAdvance(
      {
        queue: queue as never,
        item: { id: 5, taskId: 1, startedAt: new Date(Date.now() - 28 * 60000) } as never,
        currentStatus: phase,
        broadcast: () => {},
      },
      { success: false, error, output } as never,
      {
        prisma: client(),
        wallClockNotify: async (n) => {
          calls.notices.push(n as unknown as Record<string, unknown>);
        },
      },
    );
  return { calls, fail };
}

const haltOf = async () =>
  (
    await db.$queryRawUnsafe<Array<{ haltReason: string | null; resumeCondition: string | null }>>(
      'SELECT haltReason, resumeCondition FROM Task WHERE id = 1',
    )
  )[0];

const causes = async () =>
  (
    await db.$queryRawUnsafe<Array<{ cause: string }>>(
      'SELECT cause FROM WorkflowTransition ORDER BY id',
    )
  ).map((r) => r.cause);

const setStatus = (status: string) =>
  db.$executeRawUnsafe('UPDATE Task SET workflowStatus = ? WHERE id = 1', status);

/** A client whose `task` calls one hook before the named method. */
function racing(method: 'findUnique' | 'updateMany', before: () => Promise<unknown>) {
  const task = new Proxy(db.task, {
    get(target, key) {
      if (key !== method) return Reflect.get(target, key);
      return async (args: unknown) => {
        await before();
        return (Reflect.get(target, key) as (a: unknown) => Promise<unknown>).call(target, args);
      };
    },
  });
  return new Proxy(db, {
    get: (target, key) => (key === 'task' ? task : Reflect.get(target, key)),
  }) as unknown as PostgresClient;
}

/** Run the second timeout of a pair through the given client. */
async function secondTimeout(prisma: PostgresClient) {
  await harness().fail('in_progress', TIMEOUT);
  const notices: unknown[] = [];
  const outcome = await handleWallClockTimeoutFailure(
    { taskId: 1, phase: 'in_progress', error: TIMEOUT },
    {
      prisma,
      notify: async (notice) => {
        notices.push(notice);
      },
    },
  );
  return { outcome, notices };
}

describe('a write that lands between the read and the halt wins', () => {
  test('a phase advance after the read: no halt, no notice', async () => {
    const { outcome, notices } = await secondTimeout(
      racing('updateMany', () => setStatus('verify_done')),
    );
    expect(outcome.halted).toBe(false);
    expect((await haltOf()).haltReason).toBeNull();
    expect(notices).toHaveLength(0);
  });

  test('a release just before the conditional write: no halt', async () => {
    const { outcome, notices } = await secondTimeout(
      racing('updateMany', async () => {
        await db.$executeRawUnsafe("UPDATE Task SET haltReason = 'no_progress' WHERE id = 1");
        expect((await releaseTaskHalt(1, '完了条件を修正して再開する', 'tester')).ok).toBe(true);
      }),
    );
    expect(outcome.halted).toBe(false);
    expect((await haltOf()).haltReason).toBeNull();
    expect(notices).toHaveLength(0);
  });

  test('a task already halted for another reason keeps that reason', async () => {
    await db.$executeRawUnsafe("UPDATE Task SET haltReason = 'no_progress' WHERE id = 1");
    const { outcome } = await secondTimeout(client());
    expect(outcome.halted).toBe(false);
    expect((await haltOf()).haltReason).toBe('no_progress');
  });

  test('a failing task read falls back to the retry', async () => {
    const { outcome } = await secondTimeout(
      racing('findUnique', async () => {
        throw new Error('read failed');
      }),
    );
    expect(outcome.halted).toBe(false);
    expect((await haltOf()).haltReason).toBeNull();
  });

  test('the latest run supplies the duration and the output tail', async () => {
    await harness().fail('in_progress', TIMEOUT);
    const notices: Array<{ durationsMs: Array<number | null>; outputTail: string }> = [];
    await handleWallClockTimeoutFailure(
      { taskId: 1, phase: 'in_progress', error: TIMEOUT, durationMs: 1, outputTail: 'fallback' },
      {
        prisma: client(),
        readLatestRun: async () => ({ durationMs: 1234, outputTail: 'from the execution' }),
        notify: async (notice) => {
          notices.push(notice);
        },
      },
    );
    expect(notices[0].durationsMs.at(-1)).toBe(1234);
    expect(notices[0].outputTail).toBe('from the execution');
  });

  test('cutting the streak twice, or with nothing open, writes at most one row', async () => {
    await breakWallClockStreak(1, 'in_progress', client());
    expect(await causes()).toEqual([]);
    await harness().fail('in_progress', TIMEOUT);
    await breakWallClockStreak(1, 'in_progress', client());
    await breakWallClockStreak(1, 'in_progress', client());
    expect(await causes()).toEqual([WALL_CLOCK_TIMEOUT_CAUSE, 'wall_clock_streak_reset']);
  });

  test('the record causes do not feed the iteration budget', () => {
    for (const cause of [
      WALL_CLOCK_TIMEOUT_CAUSE,
      'wall_clock_streak_reset',
      'wall_clock_repeat_halted',
    ]) {
      expect(isHaltSideTransitionCause(cause)).toBe(true);
    }
  });
});

describe('two timeouts of the same phase in a row', () => {
  test('halts: no re-queue, reason + record + notice, next start stopped', async () => {
    const { calls, fail } = harness();
    await fail('in_progress', TIMEOUT);
    expect(calls.retry).toBe(1); // the first timeout is retried as before
    await fail('in_progress', TIMEOUT);

    expect(calls.retry).toBe(1); // no third run is queued
    expect(calls.statuses).toEqual(['cancelled']);
    const halt = await haltOf();
    expect(halt.haltReason).toBe(WALL_CLOCK_REPEAT_HALT_REASON);
    expect(halt.resumeCondition).toContain('in_progress');
    expect(await causes()).toEqual([
      WALL_CLOCK_TIMEOUT_CAUSE,
      WALL_CLOCK_TIMEOUT_CAUSE,
      'wall_clock_repeat_halted',
    ]);
    const record = (
      await db.$queryRawUnsafe<Array<{ metadata: string }>>(
        "SELECT metadata FROM WorkflowTransition WHERE cause = 'wall_clock_repeat_halted'",
      )
    )[0];
    const meta = JSON.parse(record.metadata) as Record<string, unknown>;
    expect(meta.phase).toBe('in_progress');
    expect(meta.timeouts).toBe(2);
    expect(String(meta.outputTail)).toContain('last output of in_progress');
    expect((meta.durationsMs as number[]).every((ms) => ms > 27 * 60000)).toBe(true);

    expect(calls.notices).toHaveLength(1);
    expect(calls.notices[0]).toMatchObject({
      taskId: 1,
      themeId: 7,
      phase: 'in_progress',
      timeouts: 2,
    });
    // The halt guard reads this and stops the next start.
    expect(await resolveInflightHaltReason(1, 'in_progress')).toBe(WALL_CLOCK_REPEAT_HALT_REASON);
  });

  test('truncates the output tail to 500 characters', async () => {
    const { fail } = harness();
    const long = 'x'.repeat(2000);
    await fail('in_progress', TIMEOUT, long);
    const rows = await db.$queryRawUnsafe<Array<{ metadata: string }>>(
      'SELECT metadata FROM WorkflowTransition',
    );
    expect(String((JSON.parse(rows[0].metadata) as { outputTail: string }).outputTail).length).toBe(
      500,
    );
  });

  test('保存と通知の前に秘密をマスクし、その後で末尾を切り詰める', async () => {
    const { calls, fail } = harness();
    const secret = 'FAKE_TOKEN_FOR_VERIFICATION_ONLY';
    const output = `API_TOKEN=${secret.repeat(30)}\n末尾`;
    await fail('in_progress', TIMEOUT, output);
    await fail('in_progress', TIMEOUT, output);
    const rows = await db.$queryRawUnsafe<Array<{ metadata: string }>>(
      'SELECT metadata FROM WorkflowTransition',
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.metadata).not.toContain(secret);
      expect(JSON.parse(row.metadata).outputTail).toBe('API_TOKEN=[REDACTED]\n末尾');
    }
    expect(calls.notices[0].outputTail).toBe('API_TOKEN=[REDACTED]\n末尾');
  });

  test('Codex/Geminiの無出力時間切れも結線経由で2回目に停止する', async () => {
    const { calls, fail } = harness();
    const timeout = 'Execution timed out (no output for 900s)';
    expect(isWallClockTimeoutError(timeout)).toBe(true);
    await fail('in_progress', timeout);
    await fail('in_progress', timeout);
    expect(calls.retry).toBe(1);
    expect(calls.statuses).toEqual(['cancelled']);
    expect((await haltOf()).haltReason).toBe(WALL_CLOCK_REPEAT_HALT_REASON);
    expect(calls.notices).toHaveLength(1);
  });
});

describe('does not halt', () => {
  test('a single timeout is retried', async () => {
    const { calls, fail } = harness();
    await fail('in_progress', TIMEOUT);
    expect(calls.retry).toBe(1);
    expect((await haltOf()).haltReason).toBeNull();
    expect(calls.notices).toHaveLength(0);
  });

  test('a run that moved the phase forward between the timeouts resets the count', async () => {
    const { calls, fail } = harness();
    await fail('in_progress', TIMEOUT);
    // The success record: a completed phase.
    await db.$executeRawUnsafe(
      "INSERT INTO WorkflowTransition (taskId, fromStatus, toStatus, actor, cause) VALUES (1, 'in_progress', 'verify_done', 'implementer', 'phase_completed:verifier')",
    );
    await fail('in_progress', TIMEOUT);
    expect(calls.retry).toBe(2);
    expect((await haltOf()).haltReason).toBeNull();
  });

  test('timeouts of different phases are counted separately', async () => {
    const { calls, fail } = harness();
    await fail('in_progress', TIMEOUT);
    await setStatus('plan_approved');
    await fail('plan_approved', TIMEOUT);
    expect(calls.retry).toBe(2);
    expect((await haltOf()).haltReason).toBeNull();
  });

  test('other failures are retried and leave no timeout record', async () => {
    const { calls, fail } = harness();
    await fail('in_progress', 'Command failed with exit code 1');
    await fail('in_progress', 'Command failed with exit code 1');
    await fail('in_progress', 'Command failed with exit code 1');
    expect(calls.retry).toBe(3);
    expect(await causes()).toEqual([]);
    expect((await haltOf()).haltReason).toBeNull();
  });

  test('a failing record write falls back to the ordinary retry', async () => {
    const { calls, fail } = harness();
    // NOTE: Only the write fails. A missing table also breaks the no-change shortcut's marker
    // read, which re-queues without spending a retry (task 2023) and never reaches this path.
    await db.$executeRawUnsafe(
      "CREATE TRIGGER deny_record BEFORE INSERT ON WorkflowTransition BEGIN SELECT RAISE(ABORT, 'write failed'); END",
    );
    await fail('in_progress', TIMEOUT);
    await fail('in_progress', TIMEOUT);
    expect(calls.retry).toBe(2);
    expect(await causes()).toEqual([]);
    expect((await haltOf()).haltReason).toBeNull();
    expect(calls.notices).toHaveLength(0);
  });
});

describe('release starts the count again from zero', () => {
  async function halted() {
    const h = harness();
    await h.fail('in_progress', TIMEOUT);
    await h.fail('in_progress', TIMEOUT);
    expect((await haltOf()).haltReason).toBe(WALL_CLOCK_REPEAT_HALT_REASON);
    return h;
  }

  test('halt-release: one timeout after the release does not re-halt; a second does', async () => {
    const { calls, fail } = await halted();
    const released = await releaseTaskHalt(1, 'criterion fixed: 30 runs reduced to 3', 'tester');
    expect(released.ok).toBe(true);
    expect((await haltOf()).haltReason).toBeNull();

    const before = calls.retry;
    await fail('in_progress', TIMEOUT);
    expect(calls.retry).toBe(before + 1);
    expect((await haltOf()).haltReason).toBeNull();
    await fail('in_progress', TIMEOUT);
    expect((await haltOf()).haltReason).toBe(WALL_CLOCK_REPEAT_HALT_REASON);
  });

  test('a human answer releases it and the count restarts', async () => {
    const { calls, fail } = await halted();
    expect(await releaseHaltOnHumanAnswer(1, 'reduced the repeat count', 'tester')).toBe(true);
    expect((await haltOf()).haltReason).toBeNull();
    const before = calls.retry;
    await fail('in_progress', TIMEOUT);
    expect(calls.retry).toBe(before + 1);
    expect((await haltOf()).haltReason).toBeNull();
  });

  test('連続数の読取後に解除された場合、古い判定で再停止しない', async () => {
    await halted();
    let released = false;
    const racingTask = new Proxy(db.task, {
      get(target, key) {
        if (key !== 'findUnique') return Reflect.get(target, key);
        return async (args: Parameters<typeof db.task.findUnique>[0]) => {
          // 連続数の照会済み・停止列の更新前に、人の解除を完了させる。
          const result = await releaseTaskHalt(1, '完了条件を修正して再開する', 'tester');
          expect(result.ok).toBe(true);
          released = true;
          return target.findUnique(args);
        };
      },
    });
    const racingDb = new Proxy(db, {
      get: (target, key) => (key === 'task' ? racingTask : Reflect.get(target, key)),
    });
    const notices: unknown[] = [];
    // 停止前に開始され、解除と交差して届く失敗結果を再現する。
    const outcome = await handleWallClockTimeoutFailure(
      { taskId: 1, phase: 'in_progress', error: TIMEOUT },
      {
        prisma: racingDb as unknown as PostgresClient,
        notify: async (notice) => {
          notices.push(notice);
        },
      },
    );
    expect(released).toBe(true);
    expect((await haltOf()).haltReason).toBeNull();
    expect(outcome.halted).toBe(false);
    expect(notices).toHaveLength(0);
  });
});

describe('isWallClockTimeoutError', () => {
  test('matches only the timeout message', () => {
    expect(isWallClockTimeoutError(TIMEOUT)).toBe(true);
    expect(isWallClockTimeoutError('Command failed')).toBe(false);
    expect(isWallClockTimeoutError(null)).toBe(false);
    expect(isWallClockTimeoutError(undefined)).toBe(false);
  });
});
