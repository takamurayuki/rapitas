/**
 * idle-theme-resume.sqlite.test
 *
 * Task 1994, real SQLite: a user stop / pause / start that lands while an idle
 * theme's urgent concern is being judged must survive the resume write. Drives
 * the production entries (processIdleThemesImpl, processStoppingThemesImpl) with
 * the real stop / finalize mutations.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-idle-resume-'));
// The real stop mutation rewrites the restart-restore file under this directory.
const previousDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dir;
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

/** Set by the finalize-order test: runs after the `enabled:false` write, before its caller goes on. */
let afterDisableWrite: (() => Promise<void>) | null = null;
const prisma = {
  task: db.task,
  workflowTransition: db.workflowTransition,
  workflowQueueItem: db.workflowQueueItem,
  themeAutoRun: {
    findFirst: (args: never) => db.themeAutoRun.findFirst(args),
    findMany: (args: never) => db.themeAutoRun.findMany(args),
    create: (args: never) => db.themeAutoRun.create(args),
    update: (args: never) => db.themeAutoRun.update(args),
    updateMany: async (args: { where: object; data: { enabled?: boolean } }) => {
      const result = await db.themeAutoRun.updateMany(args as never);
      if (args.data.enabled === false) await afterDisableWrite?.();
      return result;
    },
  },
};

const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../config');
mock.module('../../../config', () => ({ ...realConfig, prisma, createLogger: () => logger }));
const cycle: string[] = [];
mock.module('../../observability', () => ({
  logCycleEvent: (event: string) => cycle.push(event),
  getCycleLogFilePath: () => '',
}));
mock.module('./backlog-task-promoter', () => ({
  hasPromotableBacklog: async () => false,
  promoteBacklogForTheme: async () => 0,
}));

/** Runs while the urgent-concern judgement is pending; the judgement then says "resume". */
let duringJudgement: () => Promise<unknown> = async () => {};
const realTimer = await import('./auto-run-idle-timer');
mock.module('./auto-run-idle-timer', () => ({
  ...realTimer,
  getIdleStopMinutes: async () => 60,
  countHumanOriginTodo: async () => 0,
  attemptCriticalConcernBypass: async () => {
    await duringJudgement();
    return true;
  },
  shouldRefillBacklogNow: async () => false,
}));

const { processIdleThemesImpl } = await import('./auto-run-idle-themes');
const { processStoppingThemesImpl } = await import('./auto-run-lifecycle');
const { startAutoRun, stopAutoRun, pauseAutoRun, finalizeStop } =
  await import('./theme-auto-run-mutations');
const { mapToState } = await import('./theme-auto-run-types');

const IDLE_SINCE = new Date('2026-12-01T00:00:00Z');
const at = (minutes: number) => new Date(IDLE_SINCE.getTime() + minutes * 60_000);

interface Origin {
  path: string;
  enabled: boolean;
  idleStoppedAt: Date | null;
  minutes: number;
}
const COUNTDOWN: Origin = { path: 'countdown', enabled: true, idleStoppedAt: null, minutes: 10 };
const HOLD: Origin = { path: 'expired hold', enabled: true, idleStoppedAt: null, minutes: 61 };
const TIMER_STOPPED: Origin = {
  path: 'timer stopped',
  enabled: false,
  idleStoppedAt: at(60),
  minutes: 90,
};

let themeId = 0;

const readRow = () => db.themeAutoRun.findFirst({ where: { themeId } });

/** Seeds the theme in the given idle state and returns it as the tick would read it. */
async function seed(origin: Origin) {
  const theme = await db.theme.create({ data: { name: `t-${crypto.randomUUID()}` } });
  themeId = theme.id;
  // A parked question is what turns an expired countdown into a hold.
  if (origin === HOLD) {
    await db.task.create({
      data: { title: 'parked', themeId, status: 'todo', workflowStatus: 'awaiting_question' },
    });
  }
  const row = await db.themeAutoRun.create({
    data: {
      themeId,
      status: 'idle',
      enabled: origin.enabled,
      idleSince: IDLE_SINCE,
      idleStoppedAt: origin.idleStoppedAt,
    },
  });
  return mapToState(row);
}

async function pass(origin: Origin): Promise<void> {
  const state = await seed(origin);
  await processIdleThemesImpl(prisma as never, [state], at(origin.minutes));
}

beforeEach(async () => {
  cycle.length = 0;
  afterDisableWrite = null;
  duringJudgement = async () => {};
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
});

afterAll(async () => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  await db.$disconnect();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows can keep the SQLite file locked briefly; the temp dir is disposable.
  }
});

describe.each([COUNTDOWN, HOLD, TIMER_STOPPED])('idle resume — $path', (origin) => {
  test('keeps stopping when stop is requested during judgement', async () => {
    duringJudgement = () => stopAutoRun(themeId);
    await pass(origin);
    expect(await readRow()).toMatchObject({ status: 'stopping', enabled: origin.enabled });
    expect(cycle).not.toContain('theme.resumed');
  });

  test('stays stopped when the stop finalizes during judgement', async () => {
    duringJudgement = async () => {
      await stopAutoRun(themeId);
      await finalizeStop(themeId);
    };
    await pass(origin);
    expect(await readRow()).toMatchObject({
      status: 'idle',
      enabled: false,
      idleStoppedAt: null,
    });
    expect(cycle).not.toContain('theme.resumed');
  });

  test('resumes when no stop arrives', async () => {
    await pass(origin);
    expect(await readRow()).toMatchObject({
      status: 'running',
      enabled: true,
      idleSince: null,
      idleStoppedAt: null,
    });
    expect(cycle).toContain('theme.resumed');
  });
});

describe('idle resume — other interruptions', () => {
  test('resumes during countdown when no stop arrives', async () => {
    await pass(COUNTDOWN);
    expect(await readRow()).toMatchObject({ status: 'running', idleStoppedAt: null });
  });

  test('keeps user pause made during judgement', async () => {
    duringJudgement = () => pauseAutoRun(themeId);
    await pass(COUNTDOWN);
    expect(await readRow()).toMatchObject({ status: 'paused_user' });
    expect(cycle).not.toContain('theme.resumed');
  });

  test('does not resume twice when started during judgement', async () => {
    let startedAt: Date | null | undefined;
    duringJudgement = async () => {
      await startAutoRun(themeId);
      startedAt = (await readRow())?.startedAt;
    };
    await pass(COUNTDOWN);
    expect((await readRow())?.startedAt).toEqual(startedAt as Date);
    expect(cycle).not.toContain('theme.resumed');
  });

  test('keeps the stop when judgement ends between the finalize writes', async () => {
    const state = await seed(TIMER_STOPPED);
    const judging = Promise.withResolvers<void>();
    const judgement = Promise.withResolvers<void>();
    const disabled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    duringJudgement = () => {
      judging.resolve();
      return judgement.promise;
    };
    afterDisableWrite = () => {
      disabled.resolve();
      return release.promise;
    };

    const tick = processIdleThemesImpl(prisma as never, [state], at(TIMER_STOPPED.minutes));
    await judging.promise;
    await stopAutoRun(themeId);
    const stop = processStoppingThemesImpl(prisma as never, [mapToState((await readRow())!)]);
    await disabled.promise;
    judgement.resolve();
    // Long enough for an ungated resume write to land before the second finalize write.
    await Bun.sleep(100);
    release.resolve();
    await Promise.all([tick, stop]);

    expect(await readRow()).toMatchObject({
      status: 'idle',
      enabled: false,
      idleStoppedAt: null,
    });
    expect(cycle).not.toContain('theme.resumed');
  });
});
