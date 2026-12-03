/**
 * decision-inbox-review.sqlite.test
 *
 * Regression tests for the verify findings of task 1537, on a real SQLite
 * database with the production stores:
 *   - F1: a decision that appears after the collection must keep the exclusion.
 *   - F2: a failed integration lookup for the githubPrId fallback is "unknown",
 *         not "no PR" — the exclusion stays and the claim check reports a PR decision.
 *   - F4/F5: the per-kind counts are DB counts of the very records classified,
 *            so SQLite's case-insensitive LIKE never counts a title the list excludes.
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
const dir = mkdtempSync(join(tmpdir(), 'rapitas-inbox-repro-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  log: [{ emit: 'event', level: 'query' }],
});
const queries: string[] = [];
db.$on('query', (event) => queries.push(event.query));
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
const { runDecisionInboxSync } = await import('../decision-inbox-service');
const { listDecisions } = await import('../decision-inbox');
const { questionBody } = await import('./decision-inbox-fakes');
const { findPendingDecisionKinds } = await import('../decision-inbox-task-check');
const { updateTask } = await import('../../task/task-mutations');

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

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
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

describe('F1: a decision that appears after the collection keeps the exclusion', () => {
  test('answered, then titled [Security] before the release: still excluded', async () => {
    const id = await askedTask('x');
    await sync();
    expect(await flag(id)).toBe(true);
    await db.task.update({ where: { id }, data: { workflowStatus: 'plan_created' } });
    // The new decision lands between the collection and the release.
    const racing = {
      ...exclusions,
      listOwnedTaskIds: async () => {
        await db.task.update({ where: { id }, data: { title: '[Security] token leak' } });
        return exclusions.listOwnedTaskIds();
      },
    };
    const r = await runDecisionInboxSync({ inbox, exclusions: racing, fetchState });
    expect(r.released).toEqual([]);
    expect(await flag(id)).toBe(true);
    expect(await marks(id)).toEqual(['exclude']);
  });

  test('a protected PR linked before the release: still excluded', async () => {
    const id = await askedTask('y');
    await sync();
    await db.task.update({ where: { id }, data: { workflowStatus: 'plan_created' } });
    github = { 61: { files: ['.husky/pre-commit'] } };
    const racing = {
      ...exclusions,
      listOwnedTaskIds: async () => {
        await prRow(61, id);
        return exclusions.listOwnedTaskIds();
      },
    };
    const r = await runDecisionInboxSync({ inbox, exclusions: racing, fetchState });
    expect(r.released).toEqual([]);
    expect(await flag(id)).toBe(true);
  });

  test('nothing new: the answered task is released as before', async () => {
    const id = await askedTask('z');
    await sync();
    await db.task.update({ where: { id }, data: { workflowStatus: 'plan_created' } });
    expect((await sync()).released).toEqual([id]);
    expect(await flag(id)).toBe(false);
  });
});

describe('F2: a failed integration lookup for the githubPrId fallback is unknown', () => {
  // Every query works except the integration lookup the fallback depends on.
  const broken = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'gitHubIntegration') {
        return { findMany: async () => Promise.reject(new Error('db busy')) };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as Db;

  test('the exclusion stays and the claim check still sees a PR decision', async () => {
    const id = (await db.task.create({ data: { title: 'fb', themeId, githubPrId: 70 } })).id;
    await prRow(70, null);
    github = { 70: { files: ['scripts/pre-commit-check.cjs'] } };
    await sync();
    expect(await flag(id)).toBe(true);
    const brokenInbox = createPrismaInboxStore(broken);
    const r = await runDecisionInboxSync({ inbox: brokenInbox, exclusions, fetchState });
    expect(r.released).toEqual([]);
    expect(await flag(id)).toBe(true);
    expect(await findPendingDecisionKinds(id, { db: broken as never, fetchState })).toEqual([
      'protectedPathPr',
    ]);
  });

  test('a task whose githubPrId has no open row at all is not held by the failure', async () => {
    const id = (await db.task.create({ data: { title: 'old', themeId, githubPrId: 71 } })).id;
    expect(await findPendingDecisionKinds(id, { db: broken as never, fetchState })).toEqual([]);
  });
});

describe('F4/F5: counts are DB counts of the classified records', () => {
  test('実SQLiteのcountを通り、複数質問と同じPRを参照する別タスクを数える', async () => {
    const first = await askedTask('[Security] 認証仕様');
    const second = await askedTask();
    await db.workflowFile.updateMany({
      where: { taskId: first },
      data: {
        content: questionBody(
          [
            { options: [{ key: 'A', mutatesGate: true }] },
            { options: [{ key: 'B', requiresOperatorAction: true }] },
          ],
          '## 質問1 認証',
        ),
      },
    });
    await db.task.updateMany({ where: { id: { in: [first, second] } }, data: { githubPrId: 80 } });
    await prRow(80, null);
    github = { 80: { files: ['.husky/check'] } };
    queries.length = 0;
    const list = await listDecisions(inbox, fetchState);
    expect(list.counts).toEqual({
      protectedPathPr: 2,
      specDecision: 3,
      securitySpec: 2,
      budgetHalt: 0,
    });
    const countQueries = queries.filter((query) => /COUNT\(/i.test(query));
    expect(countQueries.filter((query) => query.includes('WorkflowFile'))).toHaveLength(3);
    expect(countQueries.filter((query) => query.includes('GitHubPullRequest'))).toHaveLength(1);
  });

  test('集計前に削除された質問とclosedのPR、別連携の同番号は数えない', async () => {
    const id = await askedTask();
    await db.workflowFile.deleteMany({ where: { taskId: id } });
    await prRow(80, id);
    await db.gitHubPullRequest.updateMany({ where: { integrationId }, data: { state: 'closed' } });
    expect(await inbox.countQuestionItems([id, id])).toBe(0);
    expect(await inbox.countOpenPrs([{ integrationId, prNumber: 80 }])).toBe(0);
    await db.gitHubPullRequest.updateMany({ where: { integrationId }, data: { state: 'open' } });
    expect(await inbox.countOpenPrs([{ integrationId: integrationId + 1, prNumber: 80 }])).toBe(0);
  });

  test('a lower-case [security] title is neither listed nor counted (SQLite LIKE ignores case)', async () => {
    await db.task.create({ data: { title: '[security] lower case', themeId } });
    const list = await listDecisions(inbox, fetchState);
    expect(list.items).toEqual([]);
    expect(list.counts.securitySpec).toBe(0);
  });

  test('every kind counts what it lists', async () => {
    await db.task.create({ data: { title: '[Security] real', themeId } });
    await db.task.create({
      data: { title: 'cost', themeId, haltReason: 'budget_cost_exceeded', status: 'blocked' },
    });
    await askedTask('asked');
    const pr = (await db.task.create({ data: { title: 'pr', themeId } })).id;
    await prRow(80, pr);
    await prRow(81, pr); // two PRs of one task are two decisions
    github = { 80: { files: ['.husky/a'] }, 81: { files: ['.github/workflows/b.yml'] } };
    const list = await listDecisions(inbox, fetchState);
    const listed = (k: string) => list.items.filter((i) => i.kind === k).length;
    for (const k of ['protectedPathPr', 'specDecision', 'securitySpec', 'budgetHalt'] as const)
      expect(list.counts[k]).toBe(listed(k));
    expect(list.counts.protectedPathPr).toBe(2);
  });
});

describe('復帰境界の順序を固定した回帰', () => {
  test.each(['before', 'after'] as const)(
    '復帰の%sに人がtrueを設定しても次の同期で保持する',
    async (timing) => {
      const id = await askedTask();
      await sync();
      await db.task.update({ where: { id }, data: { workflowStatus: 'plan_created' } });
      const racing = {
        ...exclusions,
        releaseIfOwned: async (taskId: number, reason: string, material?: string) => {
          if (timing === 'before') await updateTask(asDb, taskId, { autoRunExcluded: true });
          const released = await exclusions.releaseIfOwned(taskId, reason, material);
          if (timing === 'after') await updateTask(asDb, taskId, { autoRunExcluded: true });
          return released;
        },
      };
      const result = await runDecisionInboxSync({ inbox, exclusions: racing, fetchState });
      expect(result.released).toEqual(timing === 'before' ? [] : [id]);
      expect(await flag(id)).toBe(true);
      expect((await sync()).released).toEqual([]);
      expect(await flag(id)).toBe(true);
      expect(await marks(id)).toEqual(
        timing === 'before' ? ['exclude', 'invalidate'] : ['exclude', 'release', 'invalidate'],
      );
    },
  );

  test('復帰のPR照会中に別の保護PRが紐づいたら除外を維持する', async () => {
    const id = await askedTask();
    await prRow(80, id);
    github = { 80: { files: ['.husky/check'] } };
    await sync();
    await db.task.update({ where: { id }, data: { workflowStatus: 'plan_created' } });
    github[80]!.approved = true;
    let calls = 0;
    const racingFetch = async (pr: { prNumber: number }) => {
      // 1回目は一覧、2回目は復帰用の材料取得後の再照会。
      if (++calls === 2) {
        await prRow(81, id);
        github[81] = { files: ['.github/workflows/check.yml'] };
      }
      return fetchState(pr);
    };
    expect(
      (await runDecisionInboxSync({ inbox, exclusions, fetchState: racingFetch })).released,
    ).toEqual([]);
    expect(calls).toBe(2);
    expect(await flag(id)).toBe(true);
    expect(await marks(id)).toEqual(['exclude']);
  });
});

// Task 1537 verify F6: conflicts and concurrency on the real store.
describe('exclusion writes under conflict', () => {
  /** A client whose next `failures` transactions are refused with the given error. */
  const flaky = (failures: number, err: object) => {
    let left = failures;
    let calls = 0;
    const client = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return (fn: (tx: unknown) => Promise<unknown>) => {
            calls += 1;
            if (left-- > 0) return Promise.reject(Object.assign(new Error('conflict'), err));
            return target.$transaction(fn as never);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as Db;
    return { client, calls: () => calls };
  };

  test('a write conflict (P2034) is retried as a whole: one flag change, one mark', async () => {
    const id = (await db.task.create({ data: { title: 'r', themeId } })).id;
    const f = flaky(1, { code: 'P2034' });
    expect(await createPrismaExclusionStore(f.client).exclude(id, ['budgetHalt'])).toBe(true);
    expect(f.calls()).toBe(2);
    expect(await flag(id)).toBe(true);
    expect(await marks(id)).toEqual(['exclude']);
  });

  test('a non-retryable error is not retried and leaves nothing behind', async () => {
    const id = (await db.task.create({ data: { title: 'n', themeId } })).id;
    const f = flaky(1, { code: 'P2002' });
    await expect(
      createPrismaExclusionStore(f.client).exclude(id, ['budgetHalt']),
    ).rejects.toThrow();
    expect(f.calls()).toBe(1);
    expect(await flag(id)).toBe(false);
    expect(await marks(id)).toEqual([]);
  });

  test('two concurrent excludes of one task write one mark', async () => {
    const id = (await db.task.create({ data: { title: 'c', themeId } })).id;
    const results = await Promise.all([
      exclusions.exclude(id, ['budgetHalt']),
      exclusions.exclude(id, ['budgetHalt']),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await marks(id)).toEqual(['exclude']);
  });
});
