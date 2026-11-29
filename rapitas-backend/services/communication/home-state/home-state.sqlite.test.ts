/**
 * home-state.sqlite.test
 *
 * Task 1579: the fingerprint queries run on a real (isolated) SQLite database.
 * The injected-source tests cannot catch a column name the client rejects,
 * and such a failure would only show as "no signal is ever sent".
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';
import { readHomeStateFingerprint, type HomeStateDb } from './home-state-fingerprint';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-home-state-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const read = () =>
  readHomeStateFingerprint({
    db: db as unknown as HomeStateDb,
    getActiveExecutionIds: async () => [],
    isRestartWait: () => false,
    now: () => new Date(),
  });

describe('readHomeStateFingerprint on SQLite', () => {
  it('reads every table and follows a real workflow status write', async () => {
    const empty = await read();
    const theme = await db.theme.create({ data: { name: 'home-state', isDevelopment: true } });
    await db.themeAutoRun.create({ data: { themeId: theme.id, enabled: true, status: 'running' } });
    const task = await db.task.create({ data: { title: 't', themeId: theme.id } });
    const created = await read();
    expect(created.tasks).not.toBe(empty.tasks);
    expect(created.executions).toBe(empty.executions);

    // updatedAt moves with this write; only the status may change the hash.
    await db.task.update({ where: { id: task.id }, data: { description: 'not displayed' } });
    expect(await read()).toEqual(created);
    await db.task.update({ where: { id: task.id }, data: { workflowStatus: 'research_done' } });
    expect((await read()).tasks).not.toBe(created.tasks);
  });
});
