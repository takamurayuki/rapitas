/**
 * decision-inbox-ownership.sqlite.test
 *
 * Ownership of `autoRunExcluded` on a real SQLite database (production init
 * SQL, the generated SQLite client): the inbox excludes, the person's
 * explicit PATCH ends the inbox's ownership, and a release puts back only
 * what the inbox still owns. Faults are injected with SQLite triggers so a
 * failed mark write is observed rolling the flag back with it.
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
const dir = mkdtempSync(join(tmpdir(), 'rapitas-inbox-owner-'));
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

const { createPrismaExclusionStore, createPrismaInboxStore, listInboxHeldTaskIdsFrom } =
  await import('../decision-inbox-prisma-store');
const { runDecisionInboxSync } = await import('../decision-inbox-service');
const { updateTask } = await import('../../task/task-mutations');
const { questionBody } = await import('./decision-inbox-fakes');
const { findPendingDecisionKinds } = await import('../decision-inbox-task-check');

type Db = Parameters<typeof createPrismaExclusionStore>[0];
const asDb = db as unknown as Db;
const inbox = createPrismaInboxStore(asDb);
const exclusions = createPrismaExclusionStore(asDb);

/** PR state per prNumber, as the fake GitHub reports it. */
let github: Record<number, { files: string[]; approved?: boolean; fail?: boolean }> = {};
const fetchState = async (pr: { prNumber: number }) => {
  const g = github[pr.prNumber];
  if (!g || g.fail) throw new Error('gh down');
  return {
    state: 'OPEN',
    files: g.files,
    headSha: 'h1',
    reviews: g.approved ? [{ author: 'alice', state: 'APPROVED', commitSha: 'h1' }] : [],
  };
};
const sync = () => runDecisionInboxSync({ inbox, exclusions, fetchState });
const flag = async (id: number) =>
  (await db.task.findUniqueOrThrow({ where: { id }, select: { autoRunExcluded: true } }))
    .autoRunExcluded;
const marks = async (id: number) =>
  (
    await db.assistantAction.findMany({
      where: { taskId: id, capabilityId: { startsWith: 'decision-inbox.' } },
      orderBy: { id: 'asc' },
    })
  ).map((r) => r.capabilityId.replace('decision-inbox.', ''));

let integrationId = 0;
let themeId = 0;

async function prRow(prNumber: number, linkedTaskId: number | null) {
  await db.gitHubPullRequest.create({
    data: {
      integrationId,
      prNumber,
      title: `pr${prNumber}`,
      state: 'open',
      headBranch: 'h',
      baseBranch: 'develop',
      authorLogin: 'someone',
      url: 'u',
      lastSyncedAt: new Date(),
      linkedTaskId,
    },
  });
}

const markedQuestion = questionBody([{ options: [{ key: 'A' }, { key: 'B', mutatesGate: true }] }]);

async function askedTask(title = 'asked') {
  const t = await db.task.create({
    data: { title, themeId, workflowStatus: 'awaiting_question' },
  });
  await db.workflowFile.create({
    data: {
      taskId: t.id,
      fileType: 'question',
      content: markedQuestion,
      sha256: 'x',
      sizeBytes: 1,
    },
  });
  return t.id;
}

/** A person answers: the question leaves awaiting_question (updatedAt moves too). */
async function answer(id: number) {
  await db.task.update({ where: { id }, data: { workflowStatus: 'plan_created' } });
}

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_mark');
  await db.assistantAction.deleteMany();
  await db.workflowFile.deleteMany();
  await db.gitHubPullRequest.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.gitHubIntegration.deleteMany();
  github = {};
  integrationId = (
    await db.gitHubIntegration.create({
      data: { repositoryUrl: 'https://github.com/o/r', repositoryName: 'r', ownerName: 'o' },
    })
  ).id;
  themeId = (
    await db.theme.create({ data: { name: 't', repositoryUrl: 'https://github.com/o/r' } })
  ).id;
});

describe('protected-path PRs: auto-created, registered by hand, and through githubPrId', () => {
  test('each is excluded, and released once a person approves the head', async () => {
    const direct = (await db.task.create({ data: { title: 'auto', themeId } })).id;
    const manual = (await db.task.create({ data: { title: 'manual', themeId } })).id;
    const fallback = (await db.task.create({ data: { title: 'fb', themeId, githubPrId: 30 } })).id;
    await prRow(10, direct);
    await prRow(20, manual); // a manual link writes the same linkedTaskId column
    await prRow(30, null); // only Task.githubPrId points here
    github = {
      10: { files: ['.husky/x'] },
      20: { files: ['.github/workflows/a.yml'] },
      30: { files: ['scripts/primary-guard-hook.cjs'] },
    };

    expect((await sync()).excluded).toEqual([direct, manual, fallback]);
    for (const id of [direct, manual, fallback]) expect(await flag(id)).toBe(true);

    for (const n of [10, 20, 30]) github[n]!.approved = true;
    expect((await sync()).released).toEqual([direct, manual, fallback]);
    for (const id of [direct, manual, fallback]) {
      expect(await flag(id)).toBe(false);
      expect(await marks(id)).toEqual(['exclude', 'release']);
    }
    // The approved PRs are still open: the next pass does not exclude them again.
    expect((await sync()).excluded).toEqual([]);
  });

  test('a PR with no protected path, or another task’s PR, does not exclude the task', async () => {
    const plain = (await db.task.create({ data: { title: 'plain', themeId } })).id;
    const other = (await db.task.create({ data: { title: 'o', themeId } })).id;
    const borrower = (await db.task.create({ data: { title: 'b', themeId, githubPrId: 41 } })).id;
    await prRow(40, plain);
    await prRow(41, other); // linked to `other`, so borrower's githubPrId does not adopt it
    github = { 40: { files: ['src/a.ts'] }, 41: { files: ['src/b.ts'] } };
    await sync();
    expect(await flag(plain)).toBe(false);
    expect(await flag(borrower)).toBe(false);
  });

  test('a lookup failure keeps an existing exclusion', async () => {
    const id = (await db.task.create({ data: { title: 'x', themeId } })).id;
    await prRow(50, id);
    github = { 50: { files: ['.husky/x'] } };
    await sync();
    github[50]!.fail = true;
    expect((await sync()).released).toEqual([]);
    expect(await flag(id)).toBe(true);
  });
});

describe('questions and ownership', () => {
  test('released after a normal answer even though updatedAt moved', async () => {
    const id = await askedTask();
    await sync();
    expect(await flag(id)).toBe(true);
    await answer(id);
    expect((await sync()).released).toEqual([id]);
    expect(await flag(id)).toBe(false);
  });

  test('sqlite-human-reexclude: a person setting false then true keeps their exclusion', async () => {
    const id = await askedTask();
    await sync();
    await updateTask(asDb, id, { autoRunExcluded: false });
    await updateTask(asDb, id, { autoRunExcluded: true });
    await answer(id);
    expect((await sync()).released).toEqual([]);
    expect(await flag(id)).toBe(true);
    expect(await marks(id)).toEqual(['exclude', 'invalidate', 'invalidate']);
  });

  test('a person re-sending true (same value) also takes the flag over', async () => {
    const id = await askedTask();
    await sync();
    await updateTask(asDb, id, { autoRunExcluded: true });
    await answer(id);
    await sync();
    expect(await flag(id)).toBe(true);
  });

  test('an update that omits autoRunExcluded writes no invalidation', async () => {
    const id = await askedTask();
    await sync();
    await updateTask(asDb, id, { title: 'renamed' });
    expect(await marks(id)).toEqual(['exclude']);
  });

  test('a terminal status sent with the flag writes both in one transaction', async () => {
    const id = await askedTask();
    await sync();
    await updateTask(asDb, id, { status: 'cancelled', autoRunExcluded: true });
    expect(await marks(id)).toEqual(['exclude', 'invalidate']);
    expect((await db.task.findUniqueOrThrow({ where: { id } })).status).toBe('cancelled');
  });

  test('an exclusion a person set first is never claimed or released', async () => {
    const id = await askedTask();
    await db.task.update({ where: { id }, data: { autoRunExcluded: true } });
    await sync();
    expect(await marks(id)).toEqual([]);
    await answer(id);
    await sync();
    expect(await flag(id)).toBe(true);
  });

  test('two passes write one exclusion mark', async () => {
    const id = await askedTask();
    await sync();
    await sync();
    expect(await marks(id)).toEqual(['exclude']);
  });

  test('another pending decision keeps the exclusion after the question is answered', async () => {
    const id = await askedTask('[Security] token');
    await sync();
    await answer(id);
    expect((await sync()).released).toEqual([]);
    expect(await flag(id)).toBe(true);
  });

  test('the held survey sees only live inbox exclusions with the flag set', async () => {
    const owned = await askedTask();
    const taken = await askedTask();
    await sync();
    await updateTask(asDb, taken, { autoRunExcluded: true });
    expect(await listInboxHeldTaskIdsFrom(asDb)).toEqual([owned]);
  });
});

describe('rollback', () => {
  test.each([false, true])(
    'ブロックと手動除外 %s を同時に保存しても所有権を引き継ぐ',
    async (value) => {
      const id = await askedTask();
      await sync();
      await updateTask(asDb, id, { status: 'blocked', autoRunExcluded: value });
      expect(await flag(id)).toBe(value);
      expect(await marks(id)).toEqual(['exclude', 'invalidate']);
      expect(
        await db.workflowTransition.count({
          where: { taskId: id, cause: 'manual_block_task_update' },
        }),
      ).toBe(1);
      await answer(id);
      expect((await sync()).released).toEqual([]);
      expect(await flag(id)).toBe(value);
    },
  );

  test('ブロック時の所有権記録失敗は状態・除外・停止理由をまとめて戻す', async () => {
    const id = await askedTask();
    await sync();
    const before = await db.task.findUniqueOrThrow({ where: { id } });
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_mark BEFORE INSERT ON AssistantAction WHEN NEW.capabilityId = 'decision-inbox.invalidate' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(
      updateTask(asDb, id, { status: 'blocked', autoRunExcluded: false }),
    ).rejects.toThrow();
    expect(await db.task.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: before.status,
      updatedAt: before.updatedAt,
      autoRunExcluded: true,
    });
    expect(await marks(id)).toEqual(['exclude']);
    expect(
      await db.workflowTransition.count({
        where: { taskId: id, cause: 'manual_block_task_update' },
      }),
    ).toBe(0);
  });

  test('a failed exclusion mark leaves the flag false', async () => {
    const id = await askedTask();
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_mark BEFORE INSERT ON AssistantAction WHEN NEW.capabilityId = 'decision-inbox.exclude' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(exclusions.exclude(id, ['specDecision'])).rejects.toThrow();
    expect(await flag(id)).toBe(false);
  });

  test('a failed invalidation rolls the PATCH back', async () => {
    const id = await askedTask();
    await sync();
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_mark BEFORE INSERT ON AssistantAction WHEN NEW.capabilityId = 'decision-inbox.invalidate' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(updateTask(asDb, id, { autoRunExcluded: false })).rejects.toThrow();
    expect(await flag(id)).toBe(true);
    expect(await marks(id)).toEqual(['exclude']);
  });

  test('a failed release mark keeps the exclusion', async () => {
    const id = await askedTask();
    await sync();
    await answer(id);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER fail_mark BEFORE INSERT ON AssistantAction WHEN NEW.capabilityId = 'decision-inbox.release' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(exclusions.releaseIfOwned(id, 'decided')).rejects.toThrow();
    expect(await flag(id)).toBe(true);
  });
});

describe('findPendingDecisionKinds (the claim-time check)', () => {
  const check = (id: number) => findPendingDecisionKinds(id, { db: asDb, fetchState });

  test('reads each kind straight from the DB, before any sync ran', async () => {
    const asked = await askedTask();
    const halted = (
      await db.task.create({ data: { title: 'h', themeId, haltReason: 'budget_cost_exceeded' } })
    ).id;
    const otherHalt = (
      await db.task.create({ data: { title: 'h2', themeId, haltReason: 'no_progress' } })
    ).id;
    const security = (await db.task.create({ data: { title: '[Security] x', themeId } })).id;
    const withPr = (await db.task.create({ data: { title: 'pr', themeId } })).id;
    await prRow(60, withPr);
    github = { 60: { files: ['.husky/x'] } };
    expect(await check(asked)).toEqual(['specDecision']);
    expect(await check(halted)).toEqual(['budgetHalt']);
    expect(await check(otherHalt)).toEqual([]);
    expect(await check(security)).toEqual(['securitySpec']);
    expect(await check(withPr)).toEqual(['protectedPathPr']);
    expect(await flag(asked)).toBe(false); // the check itself never writes
  });

  test('a PR lookup failure counts as waiting; a finished task never does', async () => {
    const withPr = (await db.task.create({ data: { title: 'pr', themeId } })).id;
    await prRow(61, withPr);
    github = { 61: { files: [], fail: true } };
    expect(await check(withPr)).toEqual(['protectedPathPr']);
    const done = (
      await db.task.create({ data: { title: '[Security] d', themeId, status: 'done' } })
    ).id;
    expect(await check(done)).toEqual([]);
  });
});

// A `[Security]` task stays in the inbox until it is done, so "decided" can only be said by the
// person clearing the flag. The next pass used to put the exclusion straight back (1946-1948).
describe('a person releasing a [Security] task', () => {
  const securityTask = async () =>
    (await db.task.create({ data: { title: '[Security] fix the alert', themeId } })).id;

  const pending = (id: number) => findPendingDecisionKinds(id, { db: asDb, fetchState });

  test('the release stands over later passes', async () => {
    const id = await securityTask();
    await sync();
    expect(await flag(id)).toBe(true);
    expect(await pending(id)).toEqual(['securitySpec']);
    await updateTask(asDb, id, { autoRunExcluded: false }, { humanSource: 'operator' });
    // The claim gate reads this: a released task no longer waits on a person.
    expect(await pending(id)).toEqual([]);
    expect((await sync()).excluded).toEqual([]);
    await sync();
    expect(await flag(id)).toBe(false);
    expect(await marks(id)).toEqual(['exclude', 'invalidate']);
  });

  test('clearing the flag without a human source decides nothing', async () => {
    const id = await securityTask();
    await sync();
    await updateTask(asDb, id, { autoRunExcluded: false });
    expect(await pending(id)).toEqual(['securitySpec']);
    await sync();
    expect(await flag(id)).toBe(true);
  });

  test('a person excluding it again takes the release back', async () => {
    const id = await securityTask();
    await sync();
    await updateTask(asDb, id, { autoRunExcluded: false }, { humanSource: 'operator' });
    await updateTask(asDb, id, { autoRunExcluded: true }, { humanSource: 'operator' });
    expect(await pending(id)).toEqual(['securitySpec']);
  });

  test('a [Security] task nobody released is excluded again after an inbox release', async () => {
    const id = await securityTask();
    await sync();
    await db.assistantAction.create({
      data: { taskId: id, capabilityId: 'decision-inbox.release', status: 'executed' },
    });
    await db.task.update({ where: { id }, data: { autoRunExcluded: false } });
    await sync();
    expect(await flag(id)).toBe(true);
  });

  test('a question that needs a person is still excluded after the person cleared the flag', async () => {
    const id = await askedTask();
    await sync();
    await updateTask(asDb, id, { autoRunExcluded: false }, { humanSource: 'operator' });
    await sync();
    expect(await flag(id)).toBe(true);
  });
});
