/**
 * database.request-timing.sqlite.test
 *
 * The real client counts every kind of call against the request, including the
 * ones the workspace extension re-issues on the base client. Uses a throwaway
 * SQLite file; the sibling fake-client test cannot show how Prisma composes hooks.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { SQLITE_INIT_SQL } from '../src/generated/sqlite-init-sql';

const warn = mock((_entry: Record<string, unknown>, _message: string) => {});
const logger = { info: () => {}, warn, error: () => {}, debug: () => {} };
mock.module('./logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));

const WORKSPACE = 99;
const workDir = mkdtempSync(join(tmpdir(), 'request-timing-'));
const dbPath = join(workDir, 'timing.db');
const seed = new Database(dbPath);
// The init SQL references tables before creating them.
seed.exec('PRAGMA foreign_keys = OFF;');
seed.exec(SQLITE_INIT_SQL);
seed.run('INSERT INTO "Category" ("name","updatedAt","workspaceId") VALUES (?,?,?)', [
  'alpha',
  Date.now(),
  WORKSPACE,
]);
seed.close();

const previousUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}`;

const { prisma } = await import('./database');
const { timeRequest } = await import('../middleware/request-timing');
const { runInWorkspace } = await import('../services/tenancy/workspace-context');

afterAll(async () => {
  await prisma.$disconnect();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the engine's file handle a moment longer; the OS temp dir is disposable.
  }
});

/** Run `query` inside a timed request and report what was counted for it. */
async function counted<T>(query: () => Promise<T>): Promise<{ dbQueries: unknown; result: T }> {
  warn.mockClear();
  let at = 0;
  let result!: T;
  await timeRequest(
    new Request('http://localhost/categories'),
    async () => {
      result = await query();
      at = 2000;
      return new Response('ok');
    },
    { now: () => at, readLag: () => ({ waitMs: 0, loopLagLast10sMs: 0 }) },
  );
  const [entry] = warn.mock.calls.find(([, message]) => message === 'Slow request')!;
  return { dbQueries: entry.dbQueries, result };
}

describe('request timing on a real client', () => {
  it('counts raw, model and transaction calls', async () => {
    expect((await counted(() => prisma.$queryRaw`SELECT 1`)).dbQueries).toBe(1);
    expect((await counted(() => prisma.category.findMany())).dbQueries).toBe(1);
    const batch = await counted(() =>
      prisma.$transaction([prisma.category.count(), prisma.task.count()]),
    );
    expect(batch).toEqual({ dbQueries: 2, result: [1, 0] });
    const interactive = await counted(() => prisma.$transaction((tx) => tx.category.count()));
    expect(interactive).toEqual({ dbQueries: 1, result: 1 });
  }, 60_000);

  it('counts a unique read the workspace extension re-issues, still scoped', async () => {
    const read = (workspaceId: number) =>
      counted(() =>
        runInWorkspace(workspaceId, () => prisma.category.findUnique({ where: { id: 1 } })),
      );

    const own = await read(WORKSPACE);
    expect(own.dbQueries).toBe(1);
    expect(own.result?.name).toBe('alpha');

    const other = await read(WORKSPACE - 1);
    expect(other).toEqual({ dbQueries: 1, result: null });
  }, 60_000);
});
