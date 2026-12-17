/**
 * conflict-resolved.sqlite.test
 *
 * Task 1975. markConflictResolved against a real SQLite database: after it writes, the CI-wait
 * readers (readTaskAwaitingCi / listAwaitingCi) answer true; a second pass adds nothing; and a
 * renewed conflict still goes through handleMergeConflict, whose attempt count keeps running.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1975-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const gh = { mergeState: 'CLEAN' as string | null, head: 'sha-1' as string | null };
const filed = mock(async (..._a: unknown[]) => ({ created: true, taskId: 9000 }));

mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config', () => ({ prisma: db }));
mock.module('../auto-merge-checks', () => ({
  readMergeState: async () => gh.mergeState,
  readHeadSha: async () => gh.head,
}));
mock.module('../../github/conflict-task', () => ({
  fileConflictResolutionTask: (...a: unknown[]) => filed(...a),
}));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));

const { markConflictResolved } = await import('./conflict-resolved');
const { handleMergeConflict } = await import('./conflict');
const { readTaskAwaitingCi, listAwaitingCi } = await import('../awaiting-ci-lookup');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

async function write(taskId: number, cause: string) {
  await db.workflowTransition.create({
    data: {
      taskId,
      actor: 'system',
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      cause,
      // NOTE: real time, like recordTransition — a synthetic clock would sort before its rows.
      createdAt: new Date(),
    },
  });
}
const count = (taskId: number, cause: string) =>
  db.workflowTransition.count({ where: { taskId, cause } });

async function seed() {
  const theme = await db.theme.create({
    data: { name: 'テーマ', isDevelopment: true, workingDirectory: '/repo' },
  });
  const task = await db.task.create({
    data: {
      title: '競合後のマージ待ち',
      themeId: theme.id,
      status: 'in-progress',
      workflowStatus: 'verify_done',
    },
  });
  const integration = await db.gitHubIntegration.create({
    data: { repositoryUrl: 'https://github.com/o/r', repositoryName: 'r', ownerName: 'o' },
  });
  await db.gitHubPullRequest.create({
    data: {
      integrationId: integration.id,
      prNumber: 2147,
      title: 'pr',
      state: 'open',
      headBranch: 'feature/x',
      baseBranch: 'develop',
      authorLogin: 'a',
      url: 'u',
      linkedTaskId: task.id,
      lastSyncedAt: new Date(),
    },
  });
  await write(task.id, 'verify_awaiting_required_merge');
  await write(task.id, 'auto_merge_conflict_filed');
  const cand = (extra: object = {}) => ({
    taskId: task.id,
    prNumber: 2147,
    cwd: '/repo',
    integrationId: integration.id,
    taskTitle: 't',
    baseBranch: 'develop',
    ...extra,
  });
  return { theme, task, cand };
}

beforeEach(async () => {
  gh.mergeState = 'CLEAN';
  gh.head = 'sha-1';
  filed.mockClear();
  await db.workflowTransition.deleteMany();
  await db.gitHubPullRequest.deleteMany();
  await db.gitHubIntegration.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
});

const mark = async (taskId: number, cause: string) => write(taskId, cause);

describe('markConflictResolved on SQLite', () => {
  test('scene A makes readTaskAwaitingCi true and lists the task', async () => {
    const { theme, task, cand } = await seed();
    expect(await readTaskAwaitingCi(task.id, db)).toBe(false);
    expect(await listAwaitingCi(theme.id)).toEqual([]);
    expect(await markConflictResolved(cand())).toBe(true);
    expect(await readTaskAwaitingCi(task.id, db)).toBe(true);
    expect((await listAwaitingCi(theme.id)).map((e) => e.taskId)).toEqual([task.id]);
    const row = await db.workflowTransition.findFirst({
      where: { taskId: task.id },
      orderBy: { id: 'desc' },
    });
    expect(JSON.parse(row!.metadata!)).toMatchObject({ prNumber: 2147, headSha: 'sha-1' });
  });

  test('scene A twice leaves exactly one return record', async () => {
    const { task, cand } = await seed();
    expect(await markConflictResolved(cand())).toBe(true);
    expect(await markConflictResolved(cand())).toBe(false);
    expect(await count(task.id, 'verify_awaiting_required_merge')).toBe(2); // the seed's + one return
  });

  test('scene B dirty writes nothing', async () => {
    const { task, cand } = await seed();
    gh.mergeState = 'DIRTY';
    expect(await markConflictResolved(cand())).toBe(false);
    expect(await readTaskAwaitingCi(task.id, db)).toBe(false);
  });

  test('scene E conflict count continues after return record', async () => {
    const { task, cand } = await seed();
    expect(await markConflictResolved(cand())).toBe(true);
    gh.mergeState = 'DIRTY';
    expect(await handleMergeConflict(cand(), 'dirty', mark)).toBe(true);
    expect(filed).toHaveBeenCalledTimes(1);
    expect(await count(task.id, 'auto_merge_conflict_filed')).toBe(2); // 1 before the return + 1 now
    // Resolved again, then conflicted a third time: the cap (2) already counts both filings.
    gh.mergeState = 'CLEAN';
    gh.head = 'sha-2'; // the resolution task pushed a new head
    expect(await markConflictResolved(cand())).toBe(true);
    gh.mergeState = 'DIRTY';
    expect(await handleMergeConflict(cand(), 'dirty', mark)).toBe(true);
    expect(filed).toHaveBeenCalledTimes(1);
    expect(await count(task.id, 'auto_merge_conflict_filed')).toBe(2);
  });

  test('same head after a new conflict episode is recorded once per episode, never twice in a row', async () => {
    const { task, cand } = await seed();
    expect(await markConflictResolved(cand())).toBe(true);
    expect(await markConflictResolved(cand())).toBe(false); // no new filing: nothing more
    gh.mergeState = 'DIRTY';
    await handleMergeConflict(cand(), 'dirty', mark); // base moved: a new episode, same head
    gh.mergeState = 'CLEAN';
    // NOTE: without this record the task would stay read as "not waiting for CI" after the new filing.
    expect(await markConflictResolved(cand())).toBe(true);
    expect(await markConflictResolved(cand())).toBe(false);
    expect(await readTaskAwaitingCi(task.id, db)).toBe(true);
    expect(await count(task.id, 'verify_awaiting_required_merge')).toBe(3); // seed + 2 episodes
  });
});
