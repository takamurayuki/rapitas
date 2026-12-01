/**
 * advance-tick-equivalence.sqlite.test
 *
 * Task 1683, on a real SQLite database with only a few finished tasks (below the
 * parameter limit the pre-task read breaks): companion selection and the open-PR
 * lookup answer the same with the pre-task reads and with the current ones. Also
 * covers the re-read that drops a pick which became finished between the two
 * reads, and how both new reads fail. Above the limit is covered by
 * advance-tick-param-limit.sqlite.test.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  db,
  prRow,
  resetHistory,
  seed,
  seedIntegration,
  repoDir,
} from './advance-tick-halving.sqlite.test-support';

const { selectCompanionTask } = await import('../../parallel/companion-selection');
const { resetSelectionReuse } = await import('../index');
const prCache = await import('../../open-pr-files-cache');
const { configureTickReads, resetTickReads, isStaleTerminalPick, loadCompanionSkipTaskIds } =
  await import('../../tick-reads');

afterAll(() => {
  resetSelectionReuse();
  resetTickReads();
});

type Scene = { themeId: number; ids: number[] };

const RUN = ['src/run/a.ts'];
const FREE = ['src/free/b.ts'];
const TASK_KEYS = new Set(['task', 'taskId', 'selected']);

/** Replace task ids with their position so runs on fresh rows compare. */
function normalize(value: unknown, ids: number[], key = ''): unknown {
  const label = (id: number) => (ids.includes(id) ? `T${ids.indexOf(id)}` : id);
  if (typeof value === 'number') {
    if (key === 'theme') return 'THEME';
    return TASK_KEYS.has(key) ? label(value) : value;
  }
  if (typeof value === 'string') return value.replace(/\d+/g, (m) => String(label(Number(m))));
  if (Array.isArray(value)) return value.map((v) => normalize(v, ids, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, ids, k)]));
  }
  return value;
}

const companion = (themeId: number, client: unknown = db) =>
  selectCompanionTask(client as never, themeId, 'priority', { enqueue: async () => {} });

/** Seed afresh and select once per mode; both answers must be equal. */
async function expectSame(
  scene: () => Promise<Scene>,
): Promise<{ outcome: unknown; deferred: unknown }> {
  const results: Array<{ outcome: unknown; deferred: unknown }> = [];
  for (const legacy of [true, false]) {
    await resetHistory();
    resetSelectionReuse();
    configureTickReads({ legacy });
    const { themeId, ids } = await scene();
    const outcome = await companion(themeId);
    results.push(
      normalize({ outcome, deferred: seed.deferredEvents() }, ids) as (typeof results)[number],
    );
  }
  expect(results[1]).toEqual(results[0]!);
  return results[0]!;
}

/** A finished task: excluded either by its status or by the skip read. */
const finished = (themeId: number, status = 'done', workflowStatus = 'completed') =>
  seed.seedTask(themeId, {
    status,
    workflowStatus,
    priority: 'high',
    plan: seed.smallPlan(FREE),
  });

/** Running head and companion, then every excluded kind, then the given candidates. */
async function mixedScene(candidateFiles: string[][]): Promise<Scene> {
  const base = await seed.seedSmallTheme(RUN, []);
  const { themeId } = base;
  const excluded = [
    await finished(themeId, 'blocked', 'plan_approved'),
    await finished(themeId, 'todo', 'verify_done'),
    await finished(themeId, 'todo', 'completed'),
    await finished(themeId, 'in-progress', 'completed'),
    await finished(themeId),
    await finished(themeId, 'todo', 'plan_approved'),
  ];
  await db.task.update({ where: { id: excluded.at(-1)! }, data: { haltReason: 'halted' } });
  const candidates: number[] = [];
  for (const files of candidateFiles) {
    candidates.push(await seed.seedTask(themeId, { plan: seed.smallPlan(files) }));
  }
  return { themeId, ids: [base.head, base.companion, ...excluded, ...candidates] };
}

describe('同伴の選定は新旧の照会で同じ', () => {
  const small = (candidates: string[][]) => async (): Promise<Scene> => {
    const s = await seed.seedSmallTheme(RUN, candidates);
    const done = await finished(s.themeId);
    return { themeId: s.themeId, ids: [s.head, s.companion, ...s.candidates, done] };
  };

  test('全候補が重なるときの理由と rejected', async () => {
    const result = await expectSame(small([RUN, RUN]));
    expect(result.outcome).toMatchObject({
      selected: null,
      reason: 'parallel_conflict',
      rejected: [{ taskId: 'T2' }, { taskId: 'T3' }],
    });
  });

  test('重ならない候補が1件あるときの選ばれるタスク', async () => {
    const result = await expectSame(small([RUN, FREE]));
    expect(result.outcome).toEqual({ selected: 'T3' });
  });

  test('blocked・halt・終端状態が混ざっても、対象の候補だけを選ぶ', async () => {
    const result = await expectSame(() => mixedScene([RUN, FREE]));
    expect(result.outcome).toEqual({ selected: 'T9' });
  });

  test('混在して対象が重なる候補だけなら、同じ見送り理由とイベント', async () => {
    const result = await expectSame(() => mixedScene([RUN]));
    expect(result.outcome).toMatchObject({ selected: null, rejected: [{ taskId: 'T8' }] });
  });

  test('候補が0件でも同じ理由', async () => {
    const result = await expectSame(small([]));
    expect(result.outcome).toMatchObject({ selected: null });
  });
});

describe('open PR の照会は新旧の照会で同じ', () => {
  const gh = {
    now: () => 1,
    execGh: async () => JSON.stringify({ state: 'OPEN', files: [{ path: 'a.ts' }] }),
  };

  async function lookup(themeId: number) {
    const out: Array<{ theme: number[]; repository: number[] }> = [];
    const rows: unknown[] = [];
    for (const legacy of [true, false]) {
      configureTickReads({ legacy });
      prCache.clearPrFilesCache();
      const theme = await prCache.getOpenAutoPrsForTheme(db as never, themeId, gh);
      const repository = await prCache.getOpenAutoPrsForRepository(
        db as never,
        themeId,
        undefined,
        gh,
      );
      rows.push({ theme, repository });
      out.push({
        theme: theme.map((p) => p.prNumber),
        repository: repository.map((p) => p.prNumber),
      });
    }
    expect(rows[1]).toEqual(rows[0]);
    return out[1]!;
  }

  test('テーマ内・同じリポジトリの別テーマ・別リポジトリを区別する', async () => {
    await resetHistory();
    const own = await seed.seedTheme('own');
    const peer = await seed.seedTheme('peer');
    const other = await db.theme.create({
      data: { name: 'other', isDevelopment: true, workingDirectory: `${repoDir}-other` },
    });
    const integrationId = await seedIntegration();
    const open = async (prNumber: number, themeId: number | null, state?: 'closed') =>
      db.gitHubPullRequest.create({
        data: prRow(
          integrationId,
          prNumber,
          themeId === null ? null : await seed.seedTask(themeId),
          state,
        ),
      });
    await open(1, other.id);
    await open(2, peer);
    await open(3, own);
    await open(4, null);
    await open(5, own, 'closed');
    expect(await lookup(own)).toEqual({ theme: [3], repository: [2, 3] });
  });

  test('open PR が0件なら空', async () => {
    await resetHistory();
    const own = await seed.seedTheme('own');
    await seed.seedTask(own);
    expect(await lookup(own)).toEqual({ theme: [], repository: [] });
  });
});

describe('選定後の読み直し', () => {
  test('候補照会の直前に完了済みが todo へ戻ったら stale_terminal で、枠を取らない', async () => {
    await resetHistory();
    resetSelectionReuse();
    resetTickReads();
    const base = await seed.seedSmallTheme(RUN, []);
    const stale = await finished(base.themeId);
    const free = await seed.seedTask(base.themeId, { plan: seed.smallPlan(FREE) });
    const before = await db.themeAutoRun.findFirst({ where: { themeId: base.themeId } });
    let reverted = false;
    const task = new Proxy(db.task, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as (args: unknown) => Promise<unknown>;
        if (prop !== 'findMany') return value;
        return async (args: { select?: Record<string, boolean> }) => {
          // The candidate query selects priority; the fingerprint also selects description.
          if (!reverted && args.select?.priority && !args.select.description) {
            reverted = true;
            await db.task.update({ where: { id: stale }, data: { status: 'todo' } });
          }
          return value.call(target, args);
        };
      },
    });
    const client = new Proxy(db, {
      get(target, prop) {
        if (prop === 'task') return task;
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    expect(await companion(base.themeId, client)).toEqual({
      selected: null,
      reason: 'stale_terminal',
    });
    expect(reverted).toBe(true);
    const after = await db.themeAutoRun.findFirst({ where: { themeId: base.themeId } });
    expect(after).toEqual(before);
    // The next tick reads the row as finished and takes the real candidate.
    expect(await companion(base.themeId)).toEqual({ selected: free });
  });

  const client = (findUnique: () => Promise<unknown>) => ({ task: { findUnique } }) as never;

  test.each([
    ['verify_done', true],
    ['completed', true],
    ['plan_approved', false],
    [null, false],
  ])('workflowStatus=%p の判定は %p', async (workflowStatus, expected) => {
    resetTickReads();
    expect(
      await isStaleTerminalPick(
        client(async () => ({ workflowStatus })),
        1,
      ),
    ).toBe(expected);
  });

  test('行が無い・読み取り失敗では選定を維持する', async () => {
    resetTickReads();
    expect(
      await isStaleTerminalPick(
        client(async () => null),
        1,
      ),
    ).toBe(false);
    const broken = client(async () => Promise.reject(new Error('db down')));
    expect(await isStaleTerminalPick(broken, 1)).toBe(false);
  });

  test('除外 id の読み取りが失敗したら、変更前と同じく0件', async () => {
    resetTickReads();
    const broken = { task: { findMany: async () => Promise.reject(new Error('db down')) } };
    expect(await loadCompanionSkipTaskIds(broken as never, 1)).toEqual([]);
  });
});
