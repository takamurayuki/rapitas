/**
 * decision-inbox-approval.sqlite.test
 *
 * Task 1742 end to end on a real SQLite database: the inbox excludes a task for
 * a protected-path PR, a person approves its head in the app, the next sync
 * puts the exclusion back and the pre-merge decision passes — while an
 * exclusion a person set stays. GitHub is a fake; no network, no server.
 */
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

// Real SQLite writes on a loaded Windows host exceed bun's 5s default.
setDefaultTimeout(30_000);
const dir = mkdtempSync(join(tmpdir(), 'rapitas-inbox-approval-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../communication/realtime-service', () => ({
  realtimeService: { sendTaskUpdate: noop, broadcast: noop },
  RealtimeService: class {},
}));
mock.module('../../scheduling/task-calendar-sync', () => ({
  syncTaskToCalendar: async () => {},
  syncCalendarToTask: async () => {},
}));
mock.module('../../memory/task-knowledge-extractor', () => ({
  extractKnowledgeFromTask: async () => [],
  reflectOnFailure: async () => [],
  findRelatedKnowledge: async () => [],
  searchCrossProjectKnowledge: async () => [],
}));

const { createPrismaExclusionStore, createPrismaInboxStore } =
  await import('../decision-inbox-prisma-store');
const { runDecisionInboxSync, getDecisionList } = await import('../decision-inbox-service');
const { approveProtectedPr } = await import('../decision-inbox-pr-approve');
const { findPendingDecisionKinds } = await import('../decision-inbox-task-check');
const { checkPreMergeDecision } = await import('../../workflow/auto-merge-task-guard');
const { updateTask } = await import('../../task/task-mutations');

const asDb = db as unknown as Parameters<typeof createPrismaExclusionStore>[0];
const inbox = createPrismaInboxStore(asDb);
const exclusions = createPrismaExclusionStore(asDb);

let head = 'h1';
let prState = 'OPEN';
let files = ['.husky/x'];
let reviews: Array<{ author: string; state: string; commitSha: string | null }> = [];
let githubDown = false;
const fetchState = async () => {
  if (githubDown) throw new Error('gh down');
  return { state: prState, files, headSha: head, reviews };
};
const deps = { inbox, exclusions, fetchState };
const sync = () => runDecisionInboxSync(deps);
const reconciles: string[] = [];
const approve = (taskId: number, over: Record<string, unknown> = {}) =>
  approveProtectedPr(
    { taskId, prNumber: 7, repository: 'Owner/Repo', headSha: head, ...over },
    { db: asDb, fetchState, requestReconcile: (reason) => void reconciles.push(reason) },
  );
const preMerge = (taskId: number) =>
  checkPreMergeDecision(
    { taskId, prNumber: 7, repository: 'owner/repo', cwd: '/wt' },
    { fetchState },
  );

const flag = async (id: number) =>
  (await db.task.findUniqueOrThrow({ where: { id } })).autoRunExcluded;
const approvals = (id: number) =>
  db.assistantAction.findMany({
    where: { taskId: id, capabilityId: 'decision-inbox.pr-approval' },
  });
const resumes = (id: number) =>
  db.workflowTransition.count({ where: { taskId: id, cause: 'auto_merge_approval_resumed' } });
const transition = (taskId: number, cause: string) =>
  db.workflowTransition.create({
    data: { taskId, cause, actor: 'system', toStatus: 'verify_done', metadata: '{}' },
  });

let taskId = 0;

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_resume');
  await db.assistantAction.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.gitHubPullRequest.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.gitHubIntegration.deleteMany();
  head = 'h1';
  prState = 'OPEN';
  files = ['.husky/x'];
  reviews = [];
  githubDown = false;
  reconciles.length = 0;
  const integration = await db.gitHubIntegration.create({
    data: {
      repositoryUrl: 'https://github.com/Owner/Repo',
      repositoryName: 'Repo',
      ownerName: 'Owner',
    },
  });
  const theme = await db.theme.create({ data: { name: 't' } });
  taskId = (
    await db.task.create({
      data: {
        title: 'protected',
        themeId: theme.id,
        status: 'in-progress',
        workflowStatus: 'verify_done',
      },
    })
  ).id;
  await db.gitHubPullRequest.create({
    data: {
      integrationId: integration.id,
      prNumber: 7,
      title: 'pr',
      state: 'open',
      headBranch: 'h',
      baseBranch: 'develop',
      authorLogin: 'someone',
      url: 'u',
      lastSyncedAt: new Date(),
      linkedTaskId: taskId,
    },
  });
});

describe('approving in the app lets the merge proceed', () => {
  test('the inbox’s exclusion is released and the pre-merge decision passes', async () => {
    expect((await sync()).excluded).toEqual([taskId]);
    expect((await getDecisionList(deps)).items[0]!.pr).toEqual({
      number: 7,
      repository: 'Owner/Repo',
      headSha: 'h1',
      protectedFiles: ['.husky/x'],
      changesRequested: false,
    });
    expect(await preMerge(taskId)).toEqual({ ok: false, reason: 'awaiting_human_approval' });

    expect(await approve(taskId)).toEqual({ ok: true });
    expect(reconciles).toHaveLength(1);
    expect(await preMerge(taskId)).toEqual({ ok: false, reason: 'excluded' });

    expect((await sync()).released).toEqual([taskId]);
    expect(await flag(taskId)).toBe(false);
    expect((await getDecisionList(deps)).items).toEqual([]);
    expect(await preMerge(taskId)).toEqual({ ok: true, headSha: 'h1' });
    expect(await findPendingDecisionKinds(taskId, { db: asDb, fetchState })).toEqual([]);

    const [record] = await approvals(taskId);
    expect(JSON.parse(record!.resultJson!)).toMatchObject({
      prNumber: 7,
      repository: 'owner/repo',
      headSha: 'h1',
    });
    expect(Date.parse(JSON.parse(record!.resultJson!).approvedAt)).not.toBeNaN();
  });

  test('an exclusion a person set stays after the approval and the sync', async () => {
    await sync();
    await updateTask(asDb, taskId, { autoRunExcluded: true });
    expect(await approve(taskId)).toEqual({ ok: true });
    await sync();
    expect(await flag(taskId)).toBe(true);
  });

  test('a moved head brings the item and the exclusion back', async () => {
    await sync();
    await approve(taskId);
    await sync();
    head = 'h2';
    expect((await sync()).excluded).toEqual([taskId]);
    expect((await getDecisionList(deps)).items).toHaveLength(1);
    expect(await preMerge(taskId)).toEqual({ ok: false, reason: 'awaiting_human_approval' });
  });

  test('approving the same head twice records one approval and one resume', async () => {
    expect(await approve(taskId)).toEqual({ ok: true });
    expect(await approve(taskId)).toEqual({ ok: true });
    expect(await approvals(taskId)).toHaveLength(1);
    expect(await resumes(taskId)).toBe(1);
  });

  test('a landed task gets the approval but no resume', async () => {
    await transition(taskId, 'auto_merged');
    await approve(taskId);
    expect(await resumes(taskId)).toBe(0);
  });

  test('a failed resume write leaves no approval behind', async () => {
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_resume BEFORE INSERT ON WorkflowTransition BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(approve(taskId)).rejects.toThrow();
    expect(await approvals(taskId)).toHaveLength(0);
    expect(reconciles).toHaveLength(0);
  });
});

describe('refusals write nothing', () => {
  test.each([
    ['head_changed', () => {}, { headSha: 'old' }],
    ['not_candidate', () => {}, { prNumber: 8 }],
    ['not_candidate', () => {}, { repository: 'other/repo' }],
    ['lookup_failed', () => void (githubDown = true), {}],
    ['not_open', () => void (prState = 'MERGED'), {}],
    ['no_protected_path', () => void (files = ['README.md']), {}],
    [
      'changes_requested',
      () => void (reviews = [{ author: 'bob', state: 'CHANGES_REQUESTED', commitSha: 'h0' }]),
      {},
    ],
  ])('%s', async (reason, arrange, over) => {
    arrange();
    expect(await approve(taskId, over)).toEqual({ ok: false, reason: reason as never });
    expect(await approvals(taskId)).toHaveLength(0);
    expect(await resumes(taskId)).toBe(0);
    expect(reconciles).toHaveLength(0);
  });
});

describe('the exhaustion handoff’s exclusion', () => {
  const handOff = async () => {
    await db.task.update({ where: { id: taskId }, data: { autoRunExcluded: true } });
    await transition(taskId, 'auto_merge_operator_handoff');
  };

  test('is taken back by the approval itself', async () => {
    await handOff();
    await approve(taskId);
    expect(await flag(taskId)).toBe(false);
  });

  test('stays when a person set the flag after the handoff', async () => {
    await handOff();
    await new Promise((r) => setTimeout(r, 5));
    await updateTask(asDb, taskId, { autoRunExcluded: true });
    await approve(taskId);
    expect(await flag(taskId)).toBe(true);
  });

  test('an old handoff does not clear an exclusion the inbox owns now', async () => {
    await transition(taskId, 'auto_merge_operator_handoff');
    await sync();
    await approve(taskId);
    expect(await flag(taskId)).toBe(true); // left to the sync, which records the release
    expect((await sync()).released).toEqual([taskId]);
  });
});
