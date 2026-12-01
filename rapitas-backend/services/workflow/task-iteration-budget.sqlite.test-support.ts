/**
 * task-iteration-budget.sqlite.test-support
 *
 * Test-only: a temporary SQLite database built from the production init SQL
 * (WAL), with the config modules pointed at it, that records every Prisma
 * operation (time, returned rows), can run code right after a chosen operation,
 * and tracks the un-awaited spend notices. Not a test itself.
 *
 * NOTE: Import this before any module under test (and load those with
 * `await import`) — bun's mock.module must be installed first.
 */
import { mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-iteration-budget-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec('PRAGMA journal_mode=WAL');
init.exec(SQLITE_INIT_SQL);
init.close();

/** One recorded Prisma operation. */
export interface RecordedOperation {
  model: string;
  operation: string;
  args: unknown;
  ms: number;
  rows: number;
}

type AfterHook = (op: { model: string; operation: string; args: unknown }) => Promise<void>;

/** Uninstrumented client, for seeding and for writes made from inside a hook. */
export const raw = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  log: [{ emit: 'event', level: 'query' }],
});

const operations: RecordedOperation[] = [];
let afterHook: AfterHook | null = null;
let sqlCapture: string[] | null = null;
(raw as unknown as { $on(e: 'query', cb: (q: { query: string }) => void): void }).$on(
  'query',
  (q) => {
    sqlCapture?.push(q.query);
  },
);

/** The client the code under test sees. */
export const db = raw.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        const t0 = performance.now();
        const result: unknown = await query(args);
        const rows = Array.isArray(result) ? result.length : result === null ? 0 : 1;
        operations.push({ model, operation, args, ms: performance.now() - t0, rows });
        await afterHook?.({ model, operation, args });
        return result;
      },
    },
  },
}) as unknown as PrismaClient;

/** Warnings and errors logged by the code under test. */
export const warnings: string[] = [];
const record = (...parts: unknown[]) => {
  warnings.push(String(parts[parts.length - 1]));
};
const logger = { info() {}, debug() {}, warn: record, error: record, fatal: record };

mock.module('../../config/logger', () => ({
  logger,
  createLogger: () => logger,
  getBackendLogFilePath: () => join(dir, 'backend.log'),
}));
mock.module('../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
const config = await import('../../config');
mock.module('../../config', () => ({ ...config, prisma: db }));

// The notice is fired with `void`, so its promise has to be collected here to
// measure (and wait for) the whole judgement. Copied before mocking: the live
// binding would otherwise point at the wrapper itself.
const notice = { ...(await import('./task-spend-notice')) };
const pendingNotices: Promise<unknown>[] = [];
mock.module('./task-spend-notice', () => ({
  ...notice,
  reportLifetimeSpendNotice: (...args: Parameters<typeof notice.reportLifetimeSpendNotice>) => {
    const p = notice.reportLifetimeSpendNotice(...args);
    pendingNotices.push(p);
    return p;
  },
}));

/** Wait for every spend notice started so far. */
export async function settleNotices(): Promise<void> {
  await Promise.all(pendingNotices.splice(0));
}

/** Take (and clear) the operations recorded so far. */
export function takeOperations(): RecordedOperation[] {
  return operations.splice(0);
}

/** Run `hook` right after each operation; null removes it. */
export function setAfterOperation(hook: AfterHook | null): void {
  afterHook = hook;
}

/**
 * EXPLAIN QUERY PLAN of every AgentExecution statement `fn` runs.
 *
 * @param fn - Work whose SQL is captured / SQL を採る処理
 * @returns One line per statement / 文ごとの実行計画
 */
export async function explainExecutionReads(fn: () => Promise<unknown>): Promise<string[]> {
  sqlCapture = [];
  await fn();
  // Query events arrive asynchronously.
  await new Promise((r) => setTimeout(r, 100));
  const captured = sqlCapture.filter((sql) => /FROM `main`\.`AgentExecution`/.test(sql));
  sqlCapture = null;
  const reader = new Database(dbPath, { readonly: true });
  const plans = captured.map((sql) =>
    (reader.query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join(' / '),
  );
  reader.close();
  return plans;
}

/** Disconnect and delete the temporary database. */
export async function disposeDatabase(): Promise<void> {
  await raw.$disconnect();
  rmSync(dir, { recursive: true, force: true });
}

const ENV_KEYS = [
  'RAPITAS_TASK_SPEND_NOTICE_USD',
  'RAPITAS_TASK_BUDGET_USD',
  'RAPITAS_ITERATION_TIME_BUDGET_MS',
  'RAPITAS_ITERATION_ATTEMPTS_BUDGET',
  'RAPITAS_ITERATION_NO_PROGRESS_STATUS_REPEAT_MIN',
  'RAPITAS_ITERATION_NO_PROGRESS_ATTEMPTS_MIN',
] as const;

/**
 * Remove the budget env vars so the defaults apply.
 *
 * @returns Restores the saved values / 元に戻す関数
 */
export function useDefaultBudgetEnv(): () => void {
  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  for (const k of ENV_KEYS) delete process.env[k];
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}
