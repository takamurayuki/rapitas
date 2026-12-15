/**
 * verification-job-environment.sqlite.test
 *
 * The per-component hashes and the mismatch note (task 1886) must survive a
 * real TimelineEvent write and read on SQLite, not only an in-memory timeline.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-verify-env-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
mock.module('../../config/database', () => ({ prisma: db }));

const { recordJobStart, recordJobFinish, getJobByRunId, findReusablePassingJob } =
  await import('./verification-job-store');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const PARTS = Object.fromEntries(
  ['dependencies', 'code', 'env', 'settings', 'base', 'tools'].map((n) => [n, `${n}-1`]),
);

describe('environment components on SQLite', () => {
  test('are saved, read back and compared', async () => {
    await recordJobStart(7, 'r1', 'key', {
      operation: 'test',
      worktreePath: dir,
      revision: null,
    });
    await recordJobFinish(7, 'r1', {
      status: 'completed',
      ok: true,
      unverifiable: false,
      checks: [],
      fingerprintAtFinish: 'key',
      environmentId: 'env-0',
      environmentParts: PARTS,
      environmentMismatch: { runId: 'r0', differing: ['base'] },
    });

    const saved = await getJobByRunId(7, 'r1');
    expect(saved?.environmentId).toBe('env-0');
    expect(saved?.environmentParts).toEqual(PARTS);
    expect(saved?.environmentMismatch).toEqual({ runId: 'r0', differing: ['base'] });

    const reports: unknown[] = [];
    const now = Object.assign(async () => 'env-1', {
      parts: async () => ({ ...PARTS, tools: 'tools-2' }),
    });
    expect(await findReusablePassingJob(7, 'key', now, (m) => reports.push(m))).toBeNull();
    expect(reports).toEqual([{ runId: 'r1', differing: ['tools'] }]);
  }, 30_000);
});
