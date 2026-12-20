/**
 * auto-merge-task-guard.idle.integration.test
 *
 * Task 1666 against a REAL SQLite database and the REAL guard: an enabled theme
 * that is merely idle no longer holds back its verified task's completion.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-idle-merge-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
// The completion's outcome evaluation is out of scope here; keep the real one off.
mock.module('./completion-outcome', () => ({ recordCompletionOutcome: async () => {} }));
mock.module('../../config/database', () => ({ prisma: db }));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../config');
mock.module('../../config', () => ({ ...realConfig, prisma: db, createLogger: () => logger }));

mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('./auto-merge-notify', () => ({ notify: async () => {} }));
const realPolicy = await import('./automation-policy');
mock.module('./automation-policy', () => ({
  ...realPolicy,
  resolveAutomationPolicy: async () => ({ autoMergePR: true }),
}));
let integrationId = 0;
const realPrLink = await import('../github/pr-link');
mock.module('../github/pr-link', () => ({
  ...realPrLink,
  resolveIntegrationId: async () => integrationId,
}));
const realMergeOps = await import('../agents/orchestrator/git-operations/pr/pr-merge-ops');
mock.module('../agents/orchestrator/git-operations/pr/pr-merge-ops', () => ({
  ...realMergeOps,
  readAuthoritativeMergeState: async (_cwd: string, prNumber: number) => ({
    number: prNumber,
    state: 'MERGED',
    baseRefName: 'develop',
    mergedAt: '2026-11-30T00:00:00Z',
  }),
}));

const { completeTaskRow } = await import('./auto-merge-completion');
const { recoverMergedTasks } = await import('./auto-merge-recovery');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.taskDeliverableCompletion.deleteMany();
  await db.task.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.theme.deleteMany();
});

/** A verified, still-held task under a theme whose auto-run row is idle. */
async function heldTask(enabled: boolean, githubPrId: number | null = null) {
  const theme = await db.theme.create({ data: { name: `T-${enabled}-${githubPrId}` } });
  await db.themeAutoRun.create({ data: { themeId: theme.id, enabled, status: 'idle' } });
  return db.task.create({
    data: {
      title: 'A',
      themeId: theme.id,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      githubPrId,
    },
  });
}

const read = (id: number) => db.task.findUniqueOrThrow({ where: { id } });

describe('an idle theme and its verified task', () => {
  test('enabled idle: completeTaskRow completes the task', async () => {
    const task = await heldTask(true);
    expect(await completeTaskRow(task.id)).toBe(true);
    expect(await read(task.id)).toMatchObject({ status: 'done', workflowStatus: 'completed' });
    // A second completion, by either path, finds nothing held and records nothing.
    expect(await completeTaskRow(task.id)).toBe(false);
    expect(await recoverMergedTasks()).toEqual([]);
    expect(await db.taskDeliverableCompletion.count({ where: { taskId: task.id } })).toBe(1);
  });

  test('disabled idle: completeTaskRow leaves the task held', async () => {
    const task = await heldTask(false);
    expect(await completeTaskRow(task.id)).toBe(false);
    expect(await read(task.id)).toMatchObject({
      status: 'in-progress',
      workflowStatus: 'verify_done',
    });
  });

  test('enabled idle: recoverMergedTasks completes an already merged task (regression)', async () => {
    const integration = await db.gitHubIntegration.create({
      data: { repositoryUrl: 'https://github.com/o/r', repositoryName: 'r', ownerName: 'o' },
    });
    integrationId = integration.id;
    const task = await heldTask(true, 9);
    await db.gitHubPullRequest.create({
      data: {
        integrationId,
        prNumber: 9,
        title: 'A',
        state: 'open',
        headBranch: 'feature/a',
        baseBranch: 'develop',
        authorLogin: 'agent',
        url: 'https://github.com/o/r/pull/9',
        linkedTaskId: task.id,
        lastSyncedAt: new Date(),
      },
    });
    expect(await recoverMergedTasks()).toEqual([task.id]);
    expect(await read(task.id)).toMatchObject({ status: 'done', workflowStatus: 'completed' });
  });
});
