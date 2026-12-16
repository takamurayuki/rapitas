/**
 * plan-carve-out.test
 *
 * Task 1622 AC1 on a real SQLite database: a carve-out moves the task back to
 * research_done, files one follow-up that inherits theme, priority and project
 * and waits for the task, never files the same growth twice, is completed by
 * recovery after a crash, reads as the newest operator decision, and is named
 * to the verifier.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

let failFollowUpRead = false;
const task = new Proxy(db.task, {
  get(target, prop, receiver) {
    if (prop === 'findMany' && failFollowUpRead) {
      return async () => {
        throw new Error('db down');
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});
const prisma = new Proxy(db, {
  get: (target, prop, receiver) => (prop === 'task' ? task : Reflect.get(target, prop, receiver)),
});
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
  createLogger: () => noop,
  logger: noop,
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => process.cwd(),
}));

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
const redispatched: number[] = [];
mock.module('../workflow-redispatch', () => ({
  REDISPATCH_DELAY_MS: 1000,
  scheduleWorkflowRedispatch: (taskId: number) => {
    redispatched.push(taskId);
  },
}));

const { carveOutGrowth, recoverPendingCarveOuts, buildCarveOutVerifierSection } =
  await import('./plan-carve-out');
const { collectOperatorDecisions } = await import('../plan-decision/operator-decisions');

afterAll(dispose);

const CAUSE = 'plan_growth_carved_out';
const origin = {
  kind: 'question_answer' as const,
  label: 'オペレーター代理回答',
  text: 'c も直す',
};

async function seedTask(over: Record<string, unknown> = {}) {
  const theme = await db.theme.create({ data: { name: `t-${Date.now()}-${Math.random()}` } });
  const project = await db.project.create({ data: { name: `p-${Math.random()}` } });
  return db.task.create({
    data: {
      title: '元のタスク',
      status: 'in-progress',
      workflowStatus: 'plan_created',
      priority: 'urgent',
      themeId: theme.id,
      projectId: project.id,
      ...over,
    },
  });
}

async function carve(taskId: number, added = ['b.ts', 'c.ts']) {
  const t = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  return carveOutGrowth({
    taskId,
    fromStatus: t.workflowStatus ?? 'plan_created',
    expectedUpdatedAt: t.updatedAt,
    sha256: `sha-${Math.random()}`,
    baselineFiles: ['a.ts'],
    addedFiles: added,
    origin,
    redispatch: true,
    language: 'ja',
  });
}

const followUpsOf = (taskId: number) =>
  db.task.findMany({
    where: { description: { startsWith: `範囲の切り出し元: #${taskId} / ` } },
    orderBy: { id: 'asc' },
  });
const settledOf = (taskId: number) =>
  db.timelineEvent.count({
    where: { eventType: 'plan_growth_carve_settled', correlationId: `task_${taskId}` },
  });

beforeEach(() => {
  failFollowUpRead = false;
  redispatched.length = 0;
  failLinkOnce = false;
});

describe('carveOutGrowth', () => {
  test('moves to research_done and files one inheriting, waiting follow-up', async () => {
    const task = await seedTask();
    const r = await carve(task.id);
    expect(r.result).toBe('carved');
    expect((await db.task.findUnique({ where: { id: task.id } }))?.workflowStatus).toBe(
      'research_done',
    );
    const [f] = await followUpsOf(task.id);
    expect(r).toEqual({ result: 'carved', followUpTaskIds: [f.id] });
    expect(f).toMatchObject({
      themeId: task.themeId,
      priority: 'urgent',
      projectId: task.projectId,
      autoRunExcluded: false,
    });
    expect(f.description).toContain('c.ts');
    expect(f.description).toContain('c も直す');
    const deps = await db.taskDependency.findMany({ where: { taskId: f.id } });
    expect(deps.map((d) => d.dependsOnTaskId)).toEqual([task.id]);
    const tr = await db.workflowTransition.findFirstOrThrow({
      where: { taskId: task.id, cause: CAUSE },
    });
    expect(JSON.parse(tr.metadata ?? '{}')).toMatchObject({
      seq: 1,
      addedFiles: ['b.ts', 'c.ts'],
      newFiles: ['b.ts', 'c.ts'],
      baselineFiles: ['a.ts'],
    });
    expect(await settledOf(task.id)).toBe(1);
    expect(redispatched).toEqual([task.id]);
  });

  test('a second call on the same read version is status_moved and files nothing', async () => {
    const task = await seedTask();
    const t = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    const input = {
      taskId: task.id,
      fromStatus: 'plan_created',
      expectedUpdatedAt: t.updatedAt,
      sha256: 's',
      baselineFiles: ['a.ts'],
      addedFiles: ['b.ts'],
      origin,
      redispatch: false,
      language: 'ja' as const,
    };
    const results = await Promise.all([carveOutGrowth(input), carveOutGrowth(input)]);
    expect(results.map((r) => r.result).sort()).toEqual(['carved', 'status_moved']);
    expect(await followUpsOf(task.id)).toHaveLength(1);
    expect(await db.workflowTransition.count({ where: { taskId: task.id, cause: CAUSE } })).toBe(1);
  });

  test('a plan saved after the read (updatedAt moved) is status_moved', async () => {
    const task = await seedTask();
    const stale = (await db.task.findUniqueOrThrow({ where: { id: task.id } })).updatedAt;
    await db.task.update({ where: { id: task.id }, data: { updatedAt: new Date(Date.now() + 5) } });
    const r = await carveOutGrowth({
      taskId: task.id,
      fromStatus: 'plan_created',
      expectedUpdatedAt: stale,
      sha256: 's',
      baselineFiles: [],
      addedFiles: ['b.ts'],
      origin,
      redispatch: true,
      language: 'ja',
    });
    expect(r.result).toBe('status_moved');
    expect(redispatched).toEqual([]);
  });

  test('the same growth again files no second follow-up', async () => {
    const task = await seedTask();
    await carve(task.id);
    await db.task.update({ where: { id: task.id }, data: { workflowStatus: 'plan_created' } });
    const again = await carve(task.id);
    const follow = await followUpsOf(task.id);
    expect(follow).toHaveLength(1);
    expect(again).toEqual({ result: 'carved', followUpTaskIds: [follow[0].id] });
    const metas = (
      await db.workflowTransition.findMany({ where: { taskId: task.id, cause: CAUSE } })
    ).map((r) => JSON.parse(r.metadata ?? '{}') as { seq: number; newFiles: string[] });
    expect(metas.map((m) => [m.seq, m.newFiles.length])).toEqual([
      [1, 2],
      [2, 0],
    ]);
  });

  test('an excluded task keeps its follow-up excluded', async () => {
    const task = await seedTask({ autoRunExcluded: true });
    await carve(task.id);
    const [f] = await followUpsOf(task.id);
    expect(f.autoRunExcluded).toBe(true);
  });

  test('a crash after filing is completed by recovery, and the planner is still asked', async () => {
    const task = await seedTask();
    failLinkOnce = true;
    const r = await carve(task.id);
    expect(r).toEqual({ result: 'carved', followUpTaskIds: [] });
    expect(redispatched).toEqual([task.id]);
    const [f] = await followUpsOf(task.id);
    expect(f.autoRunExcluded).toBe(true);
    expect(await settledOf(task.id)).toBe(0);

    expect(await recoverPendingCarveOuts(task.id)).toBe(1);
    expect(await followUpsOf(task.id)).toHaveLength(1);
    expect((await db.task.findUniqueOrThrow({ where: { id: f.id } })).autoRunExcluded).toBe(false);
    expect(await db.taskDependency.count({ where: { taskId: f.id } })).toBe(1);
    expect(await settledOf(task.id)).toBe(1);
    // Nothing left to recover.
    expect(await recoverPendingCarveOuts(task.id)).toBe(0);
  });
});

describe('the carve-out as a decision and for the verifier', () => {
  test('it is the newest operator decision, after the answer that widened the scope', async () => {
    const task = await seedTask();
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        fromStatus: 'awaiting_question',
        toStatus: 'plan_created',
        actor: 'user',
        cause: 'question_resolved',
        createdAt: new Date(Date.now() - 60_000),
        metadata: JSON.stringify({
          sourceLabel: 'オペレーター代理回答',
          operatorAnswer: { answer: 'c.ts も直してよい' },
        }),
      },
    });
    await carve(task.id);
    const decisions = await collectOperatorDecisions(task.id);
    expect(decisions.map((d) => d.source)).toEqual(['question_answer', 'revision']);
    const last = decisions[decisions.length - 1];
    expect(last.text).toContain('範囲の切り出し（システム）');
    expect(last.text).toContain('c.ts');
  });

  test('the verifier section names the follow-ups and where to write them', async () => {
    const task = await seedTask();
    await carve(task.id);
    const [f] = await followUpsOf(task.id);
    const section = await buildCarveOutVerifierSection(task.id, 'ja');
    expect(section).toContain(`#${f.id}`);
    expect(section).toContain('## 未解決の懸念事項');
  });

  test('no carve-out, no section', async () => {
    const task = await seedTask();
    expect(await buildCarveOutVerifierSection(task.id, 'ja')).toBe('');
  });

  test('a failed follow-up read gives no section instead of breaking the context', async () => {
    const t = await seedTask();
    await carve(t.id);
    failFollowUpRead = true;
    expect(await buildCarveOutVerifierSection(t.id, 'ja')).toBe('');
  });
});

describe('carved child inherits the parent boundary table (#1936)', () => {
  const TABLE = '## 境界の表\n| 場合 | 結果 |\n| --- | --- |\n| A行 | a結果 |\n| B行 | b結果 |';

  test('entry E5: settle copies all rows into the carved child', async () => {
    const task = await seedTask({ description: `元の説明\n\n${TABLE}` });
    await carve(task.id);
    const [f] = await followUpsOf(task.id);
    expect(f.description).toContain('## 境界の表（元のタスク');
    expect(f.description).toContain('| A行 | a結果 |');
    expect(f.description).toContain('| B行 | b結果 |');
    expect(f.acceptanceCriteria).toContain('境界の表の各行をテストで固定する');
    const parent = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(parent.description).toContain(TABLE);
  });

  test('a carved child that is carved again still carries the table and criterion', async () => {
    const task = await seedTask({ description: `元の説明\n\n${TABLE}` });
    await carve(task.id);
    const [child] = await followUpsOf(task.id);
    await db.task.update({ where: { id: child.id }, data: { workflowStatus: 'plan_created' } });
    const next = await carve(child.id, ['d.ts']);
    expect(next.result).toBe('carved');
    const [grandchild] = await followUpsOf(child.id);
    expect(grandchild.description).toContain('| A行 | a結果 |');
    expect(grandchild.acceptanceCriteria).toContain('境界の表の各行をテストで固定する');
  });

  test('a parent without a table files the child as before', async () => {
    const task = await seedTask({ description: '表の無い説明' });
    await carve(task.id);
    const [f] = await followUpsOf(task.id);
    expect(f.description).not.toContain('境界の表');
    expect(f.acceptanceCriteria).not.toContain('境界の表の各行');
  });
});
