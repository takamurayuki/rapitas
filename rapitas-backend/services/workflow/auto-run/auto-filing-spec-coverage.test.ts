/**
 * auto-filing-spec-coverage.test
 *
 * Task 1957: every machine-filing path that used to leave goals / constraints /
 * acceptanceCriteria empty is driven through its production function on a real
 * SQLite database, and the filed task row is read back. Paths covered: the
 * idea auto-promotion, a user concern auto-promoted, a plan-growth carve-out
 * (also by recovery), and an auto-split child (both entrances).
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

type Idea = {
  id: number;
  title: string;
  content: string;
  priority: string;
  themeId: number | null;
};
let ideas: Idea[] = [];
let concernIds: number[] = [];
let failConcernRead = false;

mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../decision-ledger', () => ({ recordFilingDecision: async () => {} }));
mock.module('../workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: () => {},
}));
// Only the lists are substituted (the state in); filing runs the real code.
const realDeps = { ...(await import('../../task/task-dependencies')) };
let failLinkOnce = false;
mock.module('../../task/task-dependencies', () => ({
  ...realDeps,
  setPrerequisites: async (...args: Parameters<typeof realDeps.setPrerequisites>) => {
    if (failLinkOnce) {
      failLinkOnce = false;
      throw new Error('crash after filing');
    }
    return realDeps.setPrerequisites(...args);
  },
}));
const realBacklog = await import('../../memory/concern-backlog-service');
// Captured now: after mock.module the namespace points at the mock itself.
const realGetConcern = realBacklog.getConcern;
mock.module('../../memory/concern-backlog-service', () => ({
  ...realBacklog,
  getConcern: (id: number) =>
    failConcernRead ? Promise.reject(new Error('db down')) : realGetConcern(id),
  listConcerns: async () => ({
    concerns: concernIds.map((id) => ({ id, severity: 'medium', title: `c${id}` })),
    total: concernIds.length,
  }),
}));
const realIdeas = await import('../../memory/idea-box-service');
mock.module('../../memory/idea-box-service', () => ({
  ...realIdeas,
  listIdeas: async () => ({ ideas, total: ideas.length }),
}));

const { promoteBacklogForTheme } = await import('./backlog-promoter-execute');
const { carveOutGrowth, recoverPendingCarveOuts } = await import('../plan-growth/plan-carve-out');
const { runTaskFitSplit } = await import('../task-fit/auto-split/task-fit-split');
const { writeSplitInTransaction } = await import('../task-fit/auto-split/task-fit-split-writes');
const { prepareParts } = await import('../task-fit/auto-split/task-fit-split-writes');
const { convertConcernToTask } = await import('../../memory/concern-backlog-service');
const { DEFAULT_SPLIT_CONSTRAINTS } = await import('../../memory/idea-task-spec');

afterAll(dispose);

const list = (v: string | null): string[] => (v ? (JSON.parse(v) as string[]) : []);
async function themeWithLimit() {
  const theme = await db.theme.create({ data: { name: `t-${Math.random()}` } });
  await db.userSettings.deleteMany();
  await db.userSettings.create({ data: { autoCreateFromBacklogLimit: 1 } });
  return theme.id;
}
const filedIn = (themeId: number) => db.task.findMany({ where: { themeId } });
function expectFull(t: {
  goals: string | null;
  constraints: string | null;
  acceptanceCriteria: string | null;
}) {
  expect(list(t.goals).length).toBeGreaterThan(0);
  expect(list(t.constraints).length).toBeGreaterThan(0);
  expect(list(t.acceptanceCriteria).length).toBeGreaterThan(0);
}
async function seedConcern(themeId: number, source: string, location?: string) {
  const tags = [`source:${source}`, 'severity:medium', ...(location ? [`loc:${location}`] : [])];
  const row = await db.knowledgeEntry.create({
    data: {
      sourceType: 'concern',
      sourceId: 'open',
      title: `concern-${Math.random()}`,
      content: 'detail',
      contentHash: `h-${Math.random()}`,
      category: 'bug',
      tags: JSON.stringify(tags),
      themeId,
    },
  });
  return row.id;
}

beforeEach(() => {
  ideas = [];
  concernIds = [];
  failConcernRead = false;
});

describe('idea and concern auto-promotion (promoteBacklogForTheme)', () => {
  test('promoteBacklogForTheme files an idea with a full spec', async () => {
    const themeId = await themeWithLimit();
    ideas = [{ id: 1, title: '改善案', content: '本文', priority: 'medium', themeId }];
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    const [t] = await filedIn(themeId);
    expectFull(t);
    expect(t.description).toContain('idea #1');
  });

  test('idea child acceptance criteria include the 300-line rule', async () => {
    const themeId = await themeWithLimit();
    ideas = [{ id: 3, title: '行数', content: '本文', priority: 'medium', themeId }];
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    const [t] = await filedIn(themeId);
    expect(list(t.acceptanceCriteria).some((c) => c.includes('300行'))).toBe(true);
  });

  test('skips an idea with no theme', async () => {
    const themeId = await themeWithLimit();
    ideas = [{ id: 2, title: 'テーマ無し', content: '本文', priority: 'low', themeId: null }];
    expect(await promoteBacklogForTheme(themeId)).toBe(0);
    expect(await filedIn(themeId)).toHaveLength(0);
  });

  test('promoteBacklogForTheme files a user concern with a full spec', async () => {
    const themeId = await themeWithLimit();
    concernIds = [await seedConcern(themeId, 'user')];
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    const [t] = await filedIn(themeId);
    expectFull(t); // auto-promoted user concern has goals constraints criteria
  });

  test('a user concern whose read failed still gets a full spec', async () => {
    const themeId = await themeWithLimit();
    concernIds = [await seedConcern(themeId, 'user')];
    failConcernRead = true;
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    expectFull((await filedIn(themeId))[0]);
  });

  test('a ci_watch concern whose read failed keeps its own template', async () => {
    const themeId = await themeWithLimit();
    concernIds = [await seedConcern(themeId, 'ci_watch', 'services/x/foo.test.ts:10')];
    failConcernRead = true;
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    const t = (await filedIn(themeId))[0];
    expect(
      list(t.acceptanceCriteria).some((c) => c.includes('`services/x/foo.test.ts` が通る')),
    ).toBe(true);
  });

  test('manual conversion of user concern stays empty', async () => {
    const themeId = await themeWithLimit();
    const taskId = await convertConcernToTask(await seedConcern(themeId, 'user'));
    const t = await db.task.findUniqueOrThrow({ where: { id: taskId! } });
    expect(list(t.goals)).toEqual([]);
    expect(list(t.constraints)).toEqual([]);
    expect(list(t.acceptanceCriteria)).toEqual([]);
  });

  test('ci_watch concern keeps failing-test criteria', async () => {
    const themeId = await themeWithLimit();
    concernIds = [await seedConcern(themeId, 'ci_watch', 'services/x/foo.test.ts:10')];
    expect(await promoteBacklogForTheme(themeId)).toBe(1);
    const [t] = await filedIn(themeId);
    expectFull(t);
    expect(
      list(t.acceptanceCriteria).some((c) => c.includes('`services/x/foo.test.ts` が通る')),
    ).toBe(true);
  });
});

describe('plan-growth carve-out', () => {
  async function seedParent() {
    const theme = await db.theme.create({ data: { name: `c-${Math.random()}` } });
    return db.task.create({
      data: {
        title: 'PARENT-TITLE',
        status: 'in-progress',
        workflowStatus: 'plan_created',
        themeId: theme.id,
      },
    });
  }
  const origin = { kind: 'question_answer' as const, label: 'op', text: 'c も直す' };
  async function carve(taskId: number, added: string[]) {
    const t = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    return carveOutGrowth({
      taskId,
      fromStatus: t.workflowStatus ?? 'plan_created',
      expectedUpdatedAt: t.updatedAt,
      sha256: `sha-${Math.random()}`,
      baselineFiles: ['a.ts'],
      addedFiles: added,
      origin,
      redispatch: false,
      language: 'ja',
    });
  }
  const followUp = (taskId: number) =>
    db.task.findFirstOrThrow({
      where: { description: { startsWith: `範囲の切り出し元: #${taskId} / ` } },
    });

  test('carveOutGrowth child has all three fields (one file)', async () => {
    const parent = await seedParent();
    expect((await carve(parent.id, ['b.ts'])).result).toBe('carved');
    const f = await followUp(parent.id);
    expectFull(f); // carve-out child has goals and constraints
    expect(list(f.goals).join()).toContain('b.ts');
    expect(list(f.goals).join()).not.toContain('PARENT-TITLE');
  });

  test('recovered carve-out child has the same spec', async () => {
    const parent = await seedParent();
    failLinkOnce = true;
    await carve(parent.id, ['b.ts', 'c.ts']).catch(() => undefined);
    // The crash happened before the filing: drop the follow-up so recovery files it.
    await db.task.deleteMany({
      where: { description: { startsWith: `範囲の切り出し元: #${parent.id} / ` } },
    });
    expect(await recoverPendingCarveOuts(parent.id)).toBe(1);
    expectFull(await followUp(parent.id));
  });
});

describe('auto-split children', () => {
  const part = (n: number) => ({
    title: `部${n}`,
    scope: `範囲${n}`,
    files: [`rapitas-backend/services/p${n}/x.ts`],
    purposeIds: [`p${n}`],
    acceptanceCriteria: [`p${n} が通る`],
    dependsOn: [] as number[],
  });
  async function seedParent(constraints: string | null) {
    const theme = await db.theme.create({ data: { name: `s-${Math.random()}` } });
    return db.task.create({
      data: {
        title: '分割元',
        description: '元の説明',
        status: 'in-progress',
        workflowStatus: 'research_done',
        themeId: theme.id,
        acceptanceCriteria: JSON.stringify(['a が通る', 'b が通る']),
        constraints,
      },
    });
  }
  const children = (taskId: number) =>
    db.task.findMany({ where: { description: { startsWith: `分割元: #${taskId} / ` } } });

  test('runTaskFitSplit with empty parent constraints files a full child', async () => {
    const parent = await seedParent(null);
    const r = await runTaskFitSplit(parent.id, prepareParts([part(1), part(2)], [], null).parts);
    expect(r.ok).toBe(true);
    const [child] = await children(parent.id);
    expectFull(child); // split child gets default constraints when parent has none
    expect(list(child.constraints)).toEqual(DEFAULT_SPLIT_CONSTRAINTS);
  });

  test('writeSplitInTransaction with empty parent constraints files a full child', async () => {
    const parent = await seedParent(null);
    await db.$transaction((tx) =>
      writeSplitInTransaction(tx as never, parent.id, [part(1), part(2)], {}),
    );
    const [child] = await children(parent.id);
    expectFull(child);
  });

  test('split child keeps parent constraints', async () => {
    const parent = await seedParent(JSON.stringify(['親の制約']));
    await runTaskFitSplit(parent.id, prepareParts([part(1), part(2)], [], null).parts);
    const [child] = await children(parent.id);
    expect(list(child.constraints)).toEqual(['親の制約']);
  });
});
