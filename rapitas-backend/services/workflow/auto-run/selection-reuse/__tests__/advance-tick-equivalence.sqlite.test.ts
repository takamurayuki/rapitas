/**
 * advance-tick-equivalence.sqlite.test
 *
 * Task 1683, on real SQLite below the parameter limit: companion selection and the
 * open-PR lookup answer the same with the pre-task and current reads, also when
 * finished rows are reopened before the candidate query; plus the re-selection
 * function and failing reads. Above the limit: advance-tick-param-limit.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
  db,
  finishedTask as finished,
  FREE,
  mixedScene,
  normalize,
  prRow,
  reopenBeforeCandidateQuery,
  repoDir,
  resetHistory,
  RUN,
  seed,
  seedIntegration,
  type Scene,
} from './advance-tick-halving.sqlite.test-support';

const { selectCompanionTask } = await import('../../parallel/companion-selection');
const { resetSelectionReuse } = await import('../index');
const prCache = await import('../../open-pr-files-cache');
const {
  configureTickReads,
  resetTickReads,
  loadCompanionSkipTaskIds,
  selectExcludingStaleTerminal,
} = await import('../../tick-reads');
type Result = import('../../auto-run-selection').SelectionResult;

afterAll(() => {
  resetSelectionReuse();
  resetTickReads();
});

const companion = (themeId: number) =>
  selectCompanionTask(db as never, themeId, 'priority', { enqueue: async () => {} });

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

describe('候補照会の直前に完了済みが todo へ戻る割り込み', () => {
  /** S1 overlaps the running head, S2 does not; both outrank the followers. */
  async function interleaved(terminal: string, followers: string[][]) {
    const base = await seed.seedSmallTheme(RUN, []);
    const stale = [
      await finished(base.themeId, 'done', terminal, RUN),
      await finished(base.themeId, 'done', terminal, FREE),
    ];
    const ids = [base.head, base.companion, ...stale];
    for (const files of followers) {
      ids.push(await seed.seedTask(base.themeId, { plan: seed.smallPlan(files) }));
    }
    return { themeId: base.themeId, stale, ids };
  }

  // T2 = S1, T3 = S2, T4 = C1 (overlaps), T5 = C2 (free).
  const conflict = { selected: null, reason: 'parallel_conflict', rejected: [{ taskId: 'T4' }] };
  const none = { selected: null, reason: 'all_done' };

  test.each([
    ['completed', [RUN, FREE], { selected: 'T5' }, ['T4'], ['T5']],
    ['completed', [], none, [], []],
    ['verify_done', [RUN, FREE], { selected: 'T5' }, ['T4'], ['T5']],
    ['verify_done', [], none, [], []],
    ['completed', [RUN], conflict, ['T4'], []],
  ])('%s・後続%j は新旧で同じ', async (terminal, followers, expected, rejected, queued) => {
    const results = [];
    for (const legacy of [true, false]) {
      await resetHistory();
      resetSelectionReuse();
      configureTickReads({ legacy });
      const scene = await interleaved(terminal, followers);
      const { client, reopened } = reopenBeforeCandidateQuery(scene.stale);
      const enqueued: Array<{ taskId: number }> = [];
      const outcome = await selectCompanionTask(client as never, scene.themeId, 'priority', {
        enqueue: async ({ taskId }) => void enqueued.push({ taskId }),
      });
      expect(reopened()).toBe(true);
      results.push(
        normalize({ outcome, deferred: seed.deferredEvents(), enqueued }, scene.ids) as {
          outcome: unknown;
          deferred: Array<{ task: string }>;
          enqueued: Array<{ taskId: string }>;
        },
      );
    }
    const [before, after] = results;
    expect(after).toEqual(before!);
    expect(after!.outcome).toMatchObject(expected);
    expect(after!.deferred.map((e) => e.task)).toEqual(rejected);
    expect(after!.enqueued.map((e) => e.taskId)).toEqual(queued);
  });
});

describe('selectExcludingStaleTerminal', () => {
  const pick = (taskId: number): Result => ({ found: true, taskId });
  const refused = (taskId: number) => ({ taskId, reason: 'file_overlap' as const, detail: '' });
  const THEME = 7;
  type Where = { OR: [{ id: { in: number[] } }, { themeId: number }] };
  /** Status per id (the filter is ignored on purpose); `unjudged` match the theme. */
  function fake(statuses: Record<number, string | null>, unjudged: number[] = []) {
    const reads: number[][] = [];
    const findMany = async ({ where: { OR } }: { where: Where }) => {
      reads.push(OR[0].id.in);
      return [...OR[0].id.in, ...(OR[1].themeId === THEME ? unjudged : [])]
        .filter((id) => id in statuses)
        .map((id) => ({ id, workflowStatus: statuses[id] }));
    };
    return { client: { task: { findMany } } as never, reads };
  }
  /** Returns the results in turn and records the exclusions it was given. */
  function selection(...results: Result[]) {
    const calls: number[][] = [];
    const select = async (skip: number[]) => {
      calls.push(skip);
      return results[Math.min(calls.length, results.length) - 1]!;
    };
    return { select, calls };
  }
  const run = (client: never, select: (skip: number[]) => Promise<Result>) => {
    resetTickReads();
    return selectExcludingStaleTerminal(client, THEME, [9], select);
  };

  test('選んだ・拒否・保留・判定されない終端行を除いて選定し直す', async () => {
    const done = 'completed';
    const { client } = fake({ 1: done, 2: 'verify_done', 3: done, 5: done }, [5]);
    const first: Result = { found: true, taskId: 1, rejected: [refused(2)], deferred: [3] };
    const { select, calls } = selection(first, pick(4));
    expect(await run(client, select)).toEqual(pick(4));
    expect(calls).toEqual([[9], [9, 1, 2, 3, 5]]);
  });

  test.each<[string, Record<number, string | null>]>([
    ['plan_approved', { 1: 'plan_approved' }],
    ['null', { 1: null }],
    ['行なし', {}],
  ])('%s なら最初の結果で、選定は1回', async (_label, statuses) => {
    const { select, calls } = selection(pick(1), pick(2));
    expect(await run(fake(statuses).client, select)).toEqual(pick(1));
    expect(calls).toHaveLength(1);
  });

  test('選定し直すたびに別の終端候補が出ても、すべて除く', async () => {
    const { client } = fake({ 1: 'completed', 2: 'completed', 3: 'verify_done' });
    const { select, calls } = selection(pick(1), pick(2), pick(3), pick(4));
    expect(await run(client, select)).toEqual(pick(4));
    expect(calls.at(-1)).toEqual([9, 1, 2, 3]);
  });

  test('除外を無視して同じ id が返っても2回で終了する', async () => {
    const { select, calls } = selection(pick(1));
    expect(await run(fake({ 1: 'completed' }).client, select)).toEqual(pick(1));
    expect(calls).toHaveLength(2);
  });

  test('読み直しの失敗は最初の結果を返す', async () => {
    const broken = { task: { findMany: async () => Promise.reject(new Error('db down')) } };
    expect(await run(broken as never, selection(pick(1), pick(2)).select)).toEqual(pick(1));
  });

  test('判定した候補が0件でも1回読み、旧経路は読まない', async () => {
    const { client, reads } = fake({ 1: 'completed' });
    await run(client, selection({ found: false, reason: 'all_done' }).select);
    expect(reads).toEqual([[]]);
    configureTickReads({ legacy: true });
    const { select } = selection(pick(1));
    expect(await selectExcludingStaleTerminal(client, THEME, [], select)).toEqual(pick(1));
    expect(reads).toEqual([[]]);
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

test('除外 id の読み取りが失敗したら、変更前と同じく0件', async () => {
  resetTickReads();
  const broken = { task: { findMany: async () => Promise.reject(new Error('db down')) } };
  expect(await loadCompanionSkipTaskIds(broken as never, 1)).toEqual([]);
});
