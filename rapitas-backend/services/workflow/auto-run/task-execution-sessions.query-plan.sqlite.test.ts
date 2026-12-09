/**
 * task-execution-sessions.query-plan.sqlite.test
 *
 * EXPLAIN QUERY PLAN of all 70 task-narrowed AgentExecution reads on a temporary
 * SQLite built from the production init SQL, using the SQL Prisma really emits.
 * Prints the before/after table and pins which sites had to be rewritten.
 * Never touches the running database.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';
import {
  MULTI_TASK,
  REWRITTEN_FOR_MODE,
  SITES,
  growsWithTable,
  readsBySession,
  relationScope,
  sessionScope,
  type Scope,
  type Site,
} from './task-execution-sessions.query-plan.test-support';
import { taskExecutionFilter } from './task-execution-sessions';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-query-plan-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();

const client = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  log: [{ emit: 'event', level: 'query' }],
});
let captured: string[] = [];
(client as unknown as { $on(e: 'query', cb: (q: { query: string }) => void): void }).$on(
  'query',
  (q) => captured.push(q.query),
);

async function planOf(
  entry: Site,
  scope: Scope,
  shape: Site['args'],
): Promise<{ plan: string; where: object }> {
  const args = shape(scope);
  const model = client.agentExecution as unknown as Record<
    string,
    (a: unknown) => Promise<unknown>
  >;
  captured = [];
  await model[entry.op ?? 'findMany']({ ...args, ...(entry.op ? {} : { select: { id: true } }) });
  // Query events arrive asynchronously.
  for (let i = 0; i < 100 && captured.length === 0; i++) await Bun.sleep(5);
  const sql = captured.find((s) => /FROM `main`\.`AgentExecution`/.test(s));
  if (!sql) throw new Error(`no AgentExecution SQL for ${entry.site}`);
  const reader = new Database(dbPath, { readonly: true });
  const rows = reader.query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>;
  reader.close();
  const plan = rows.map((r) => r.detail).join(' / ');
  return { plan, where: args.where as object };
}

const rewritten = (entry: Site) => entry.fix || REWRITTEN_FOR_MODE.has(entry.site);
const results: Array<{ entry: Site; before: string; after: string; grows: boolean }> = [];
for (const entry of SITES) {
  const before = await planOf(entry, relationScope(MULTI_TASK.has(entry.site)), entry.args);
  const after = await planOf(entry, sessionScope, entry.after ?? entry.args);
  results.push({
    entry,
    before: before.plan,
    after: after.plan,
    grows: growsWithTable(before.plan, before.where as Record<string, unknown>),
  });
}

afterAll(async () => {
  await client.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe('query plans of the task-narrowed AgentExecution reads', () => {
  test('all 70 sites are measured', () => {
    const version = new Database(':memory:').query('select sqlite_version() v').get();
    console.log(`bun:sqlite ${(version as { v: string }).v}`);
    for (const r of results) {
      console.log(
        `| ${r.entry.site} | ${r.grows ? '直す' : '直さない'} | ${r.before} | ${rewritten(r.entry) ? r.after : '-'} |`,
      );
    }
    expect(results.length).toBe(70);
  });

  test('the verdict of every site matches what its plan shows', () => {
    const wrong = results.filter((r) => r.grows !== r.entry.fix);
    expect(wrong.map((r) => `${r.entry.site}: ${r.before}`)).toEqual([]);
  });

  test('every rewritten shape is driven by the sessionId index or the primary key', () => {
    const wrong = results.filter((r) => rewritten(r.entry) && !readsBySession(r.after));
    expect(wrong.map((r) => `${r.entry.site}: ${r.after}`)).toEqual([]);
  });
});

describe('reads through the session ids on a real SQLite file', () => {
  const run = async (sessionId: number, completedAt: Date | null) =>
    client.agentExecution.create({
      data: { sessionId, command: 'x', status: 'completed', completedAt },
      select: { id: true },
    });

  test('aggregate: null sort keys go last', async () => {
    const task = await client.task.create({ data: { title: 't' } });
    const config = await client.developerModeConfig.create({ data: { taskId: task.id } });
    const session = await client.agentSession.create({ data: { configId: config.id } });
    const missing = await run(session.id, null);
    const older = await run(session.id, new Date(1000));
    const newer = await run(session.id, new Date(2000));

    const ofTask = await taskExecutionFilter(client, task.id);
    const rows = await client.agentExecution.findMany({
      where: ofTask!,
      orderBy: { completedAt: 'desc' },
      select: { id: true },
    });
    expect(rows.map((r) => r.id)).toEqual([newer.id, older.id, missing.id]);
  });

  test('aggregate: a session list beyond one bind batch keeps order and take', async () => {
    // Multi-task callers can pass thousands of session ids. A plain `in` list of
    // this size panics here (unselected order column) and ignores `take`.
    const task = await client.task.create({ data: { title: 'many' } });
    const config = await client.developerModeConfig.create({ data: { taskId: task.id } });
    await client.agentSession.createMany({
      data: Array.from({ length: 2000 }, () => ({ configId: config.id })),
    });
    const sessions = await client.agentSession.findMany({
      where: { configId: config.id },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    const late = await run(sessions[0].id, new Date(2000));
    const early = await run(sessions[1999].id, new Date(1000));
    await run(sessions[1000].id, new Date(3000));

    const ofTask = await taskExecutionFilter(client, task.id);
    const rows = await client.agentExecution.findMany({
      where: ofTask!,
      orderBy: { completedAt: 'asc' },
      take: 2,
      select: { id: true },
    });
    expect(rows.map((r) => r.id)).toEqual([early.id, late.id]);
  });
});
