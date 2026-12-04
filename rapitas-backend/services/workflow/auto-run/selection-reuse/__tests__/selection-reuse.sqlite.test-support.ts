/**
 * selection-reuse.sqlite.test-support
 *
 * Real-SQLite fixture for the selection-reuse tests (task 1673): a throwaway
 * database with the desktop schema, the module mocks every test needs (logger,
 * cycle log, runner, CPU telemetry at 0 %, gh-backed open-PR reads, dev restart),
 * and call counters on the plan parsers and judgePair. Seed helpers live in
 * selection-reuse.sqlite.seed.test-support.ts.
 * Not responsible for importing the code under test — each test does that.
 */
import { afterAll, mock, setDefaultTimeout } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

// Each test seeds a real database and runs several selections; on a loaded host
// (the self-verification runs while auto-run works) bun's 5 s default timed out.
setDefaultTimeout(60_000);

const dir = mkdtempSync(join(tmpdir(), 'rapitas-sel-reuse-'));
const init = new Database(join(dir, 'test.db'));
init.exec(SQLITE_INIT_SQL);
init.close();

/** The real database. */
export const db = new PrismaClient({
  datasources: { db: { url: `file:${join(dir, 'test.db')}` } },
});
/** A working directory the import / broad-folder checks read. */
export const repoDir = join(dir, 'repo');
mkdirSync(repoDir, { recursive: true });

/** Cycle events as `[event, payload]`. */
export const cycleEvents: Array<[string, Record<string, unknown>]> = [];
/** Calls of the pure judgement functions. */
export const calls = { judgePair: 0, collectPlanFiles: 0, overlapPlanFiles: 0 };
/** Open auto-PRs the mocked gh reads return. */
export const openPrs: Array<{ prNumber: number; linkedTaskId: number; files: string[] }> = [];

const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../../config/logger', () => ({
  getBackendLogFilePath: () => '',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../../../config');
mock.module('../../../../../config', () => ({
  ...realConfig,
  prisma: db,
  createLogger: () => logger,
}));
mock.module('../../../../observability', () => ({
  logCycleEvent: (event: string, payload: Record<string, unknown>) =>
    cycleEvents.push([event, payload]),
  getCycleLogFilePath: () => '',
}));
mock.module('../../../workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      startProcessing: () => {},
      isProcessing: () => false,
      releaseQueueItem: () => true,
    }),
  },
}));
const realTelemetry = { ...(await import('../../../../system/resource-telemetry')) };
mock.module('../../../../system/resource-telemetry', () => ({
  ...realTelemetry,
  getHostCpuBusyPercent: () => 0,
  getRapitasCpuBusyPercent: () => 0,
}));
const realRestart = { ...(await import('../../dev-restart-on-dry')) };
mock.module('../../dev-restart-on-dry', () => ({
  ...realRestart,
  recordStartupCommit: async () => {},
  maybeRestartForUpdate: async () => false,
}));
// The real check reads the live backend's restart-wait state file: while that backend waited
// for a restart every head selection returned at once and the head scenes compared two no-ops.
const restartWaitPath = '../../../../scheduling/auto-restart-merged-code/restart-wait';
const realRestartWait = { ...(await import(restartWaitPath)) };
mock.module(restartWaitPath, () => ({ ...realRestartWait, isRestartWaitActive: () => false }));
const prOf = (n: number) => openPrs.find((p) => p.prNumber === n)?.files ?? [];
mock.module('../../open-pr-files-cache', () => ({
  PR_FILES_CACHE_TTL_MS: 60_000,
  clearPrFilesCache: () => {},
  getOpenAutoPrsForTheme: async (_p: unknown, themeId: number) => {
    const own = await db.task.findMany({ where: { themeId }, select: { id: true } });
    const ids = new Set(own.map((t) => t.id));
    return openPrs
      .filter((p) => ids.has(p.linkedTaskId))
      .map((p) => ({ ...p, createdAt: new Date(0) }));
  },
  getOpenAutoPrsForRepository: async () => openPrs.map((p) => ({ ...p, createdAt: new Date(0) })),
  getPrChangedFiles: async (_cwd: string, n: number) => prOf(n),
  getCurrentCiWaitPrFiles: async (_cwd: string, n: number) => prOf(n),
}));
// NOTE: the real functions are taken out BEFORE mock.module — bun patches the
// already-loaded namespace in place, so calling realRules.x inside the mock
// would call the mock itself (endless recursion).
const realRules = { ...(await import('../../parallel/parallel-safety-rules')) };
const realJudgePair = realRules.judgePair;
const realCollectPlanFiles = realRules.collectPlanFiles;
mock.module('../../parallel/parallel-safety-rules', () => ({
  ...realRules,
  judgePair: (...a: Parameters<typeof realJudgePair>) => {
    calls.judgePair++;
    return realJudgePair(...a);
  },
  collectPlanFiles: (plan: string | null | undefined) => {
    calls.collectPlanFiles++;
    return realCollectPlanFiles(plan);
  },
}));
const realOverlap = { ...(await import('../../../overlap-plan-files')) };
const realOverlapPlanFiles = realOverlap.overlapPlanFiles;
mock.module('../../../overlap-plan-files', () => ({
  ...realOverlap,
  overlapPlanFiles: (plan: string | null | undefined) => {
    calls.overlapPlanFiles++;
    return realOverlapPlanFiles(plan);
  },
}));

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

/** Zero every judgement counter. */
export function resetCalls(): void {
  calls.judgePair = 0;
  calls.collectPlanFiles = 0;
  calls.overlapPlanFiles = 0;
}

/** Total calls of the plan parsers and the pair judgement. */
export function judgementCalls(): number {
  return calls.judgePair + calls.collectPlanFiles + calls.overlapPlanFiles;
}
