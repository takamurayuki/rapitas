/**
 * selection-reuse.invalidation.sqlite.test
 *
 * Task 1673, acceptance 3, on a real SQLite database: while nothing the
 * companion selection judges on changes, the 2nd and later selections call no
 * plan parser and no pair judgement; every kind of input change makes them
 * judge again; working-tree answers (import relation, broad folder) are
 * re-asked once 60 s have passed; a judgement with a failed read is not kept.
 * Run on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  db,
  judgementCalls,
  openPrs,
  repoDir,
  resetCalls,
} from './selection-reuse.sqlite.test-support';
import {
  resetDatabase,
  savePlan,
  seedSmallTheme,
  seedTask,
  seedTheme,
  smallPlan,
} from './selection-reuse.sqlite.seed.test-support';

const { selectCompanionTask } = await import('../../parallel/companion-selection');
const { findImportRelation } = await import('../../parallel/import-relation');
const { configureSelectionReuse, resetSelectionReuse, WORKTREE_RECHECK_MS } =
  await import('../index');

const FILES = ['src/area/one.ts', 'src/area2/two.ts'];
let clock = 1_000_000;
let importCalls = 0;
let scene: Awaited<ReturnType<typeof seedSmallTheme>>;

/** Uncached import check, counted (it is also the 60 s re-check). */
const importRelated = async (cwd: string, a: string[], b: string[]) => {
  importCalls++;
  const read = (p: string) => readFile(p, 'utf8').catch(() => null);
  return (await findImportRelation(cwd, a, b, read)) != null;
};
const select = (client: unknown = db) =>
  selectCompanionTask(client as never, scene.themeId, 'priority', {
    enqueue: async () => {},
    importRelated,
  });

async function judged(client?: unknown) {
  resetCalls();
  const result = await select(client);
  return { result, calls: judgementCalls() };
}

/** First call judges and refuses, the second judges nothing and returns the same. */
async function primed(): Promise<void> {
  const first = await judged();
  expect(first.calls).toBeGreaterThan(0);
  expect(first.result).toMatchObject({ selected: null, reason: 'parallel_conflict' });
  const second = await judged();
  expect(second.calls).toBe(0);
  expect(second.result).toEqual(first.result);
}

beforeEach(async () => {
  await resetDatabase();
  rmSync(join(repoDir, 'src'), { recursive: true, force: true });
  resetSelectionReuse();
  clock = 1_000_000;
  importCalls = 0;
  configureSelectionReuse({ now: () => clock });
});

describe('入力が変わらなければ判定しない', () => {
  beforeEach(async () => {
    scene = await seedSmallTheme(FILES, [[FILES[0]!], [FILES[0]!], [FILES[1]!]]);
  });

  test('3回目以降も判定を呼ばない', async () => {
    await primed();
    expect((await judged()).calls).toBe(0);
  });

  const k = (i: number) => scene.candidates[i]!;
  const mutations: Array<[string, () => Promise<unknown>]> = [
    ['候補の状態', () => db.task.update({ where: { id: k(0) }, data: { status: 'blocked' } })],
    ['候補の説明', () => db.task.update({ where: { id: k(0) }, data: { description: 'x' } })],
    ['候補の優先度', () => db.task.update({ where: { id: k(0) }, data: { priority: 'high' } })],
    [
      '候補の除外設定',
      () => db.task.update({ where: { id: k(0) }, data: { autoRunExcluded: true } }),
    ],
    [
      '候補のワークフロー無効',
      () => db.task.update({ where: { id: k(0) }, data: { workflowDisabled: true } }),
    ],
    [
      '依存関係の追加',
      () => db.taskDependency.create({ data: { taskId: k(0), dependsOnTaskId: k(1) } }),
    ],
    ['候補の計画本文', () => savePlan(k(0), smallPlan([FILES[1]!]))],
    ['比較相手の計画本文', () => savePlan(scene.head, smallPlan([...FILES, 'src/x/y.ts']))],
    [
      'キュー項目の追加',
      () =>
        db.workflowQueueItem.create({
          data: { taskId: k(1), themeId: scene.themeId, status: 'queued' },
        }),
    ],
    [
      'キュー項目の状態',
      () =>
        db.workflowQueueItem.updateMany({
          where: { taskId: scene.companion },
          data: { status: 'waiting_approval' },
        }),
    ],
    [
      '実行中タスクの入れ替え',
      () =>
        db.themeAutoRun.updateMany({
          where: { themeId: scene.themeId },
          data: { companionTasksJson: JSON.stringify([{ taskId: k(2), since: Date.now() }]) },
        }),
    ],
    [
      'open PR の変更ファイル',
      async () => openPrs.push({ prNumber: 7, linkedTaskId: k(1), files: ['src/pr/file.ts'] }),
    ],
    ['全体の上限（3→4）', () => db.userSettings.updateMany({ data: { autoRunMaxConcurrency: 4 } })],
  ];
  for (const [name, mutate] of mutations) {
    test(`${name}を変えると判定し直す`, async () => {
      await primed();
      await mutate();
      expect((await judged()).calls).toBeGreaterThan(0);
    });
  }

  test('依存関係の削除で判定し直す', async () => {
    await db.taskDependency.create({ data: { taskId: k(0), dependsOnTaskId: k(1) } });
    await primed();
    await db.taskDependency.deleteMany({});
    expect((await judged()).calls).toBeGreaterThan(0);
  });

  test('本文が名指しする依存先の状態が変わると判定し直す', async () => {
    const other = await seedTheme('other');
    let target = await seedTask(other);
    while (target < 10) target = await seedTask(other);
    await db.task.update({ where: { id: k(0) }, data: { description: `#${target} に依存` } });
    await primed();
    await db.task.update({ where: { id: target }, data: { status: 'done' } });
    expect((await judged()).calls).toBeGreaterThan(0);
  });

  test('全体のワークフロー無効は理由が変わる', async () => {
    await primed();
    await db.userSettings.updateMany({ data: { workflowDisabledGlobally: true } });
    const after = await judged();
    expect(after.result).toMatchObject({ reason: 'workflow_disabled_globally' });
  });

  test('テーマ内の上限（3→4、全体の上限5）を変えると判定し直す', async () => {
    await db.userSettings.updateMany({ data: { autoRunMaxConcurrency: 5 } });
    await primed();
    await db.userSettings.updateMany({ data: { autoRunMaxConcurrencyPerTheme: 4 } });
    expect((await judged()).calls).toBeGreaterThan(0);
  });

  test('テーマ内の上限の環境変数を変えると判定し直す', async () => {
    await db.userSettings.updateMany({ data: { autoRunMaxConcurrency: 5 } });
    await primed();
    process.env.AUTO_RUN_THEME_MAX_CONCURRENCY = '4';
    try {
      expect((await judged()).calls).toBeGreaterThan(0);
    } finally {
      delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
    }
  });

  test('全体の上限で頭打ちのままのテーマ内の上限の変更では使い回す', async () => {
    await primed();
    // Effective per-theme limit stays min(4, 3) = 3: the judgement would not change.
    await db.userSettings.updateMany({ data: { autoRunMaxConcurrencyPerTheme: 4 } });
    expect((await judged()).calls).toBe(0);
  });

  /** The real client, with `hook` run (once) in place of the filter's first task read. */
  const withHook = (hook: () => Promise<void>) => {
    let pending = true;
    return new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'task') return Reflect.get(target, prop, receiver);
        return new Proxy(target.task, {
          get(t, p, r) {
            const v = Reflect.get(t, p, r);
            if (p !== 'findUnique' || !pending || typeof v !== 'function') {
              return typeof v === 'function' ? v.bind(t) : v;
            }
            pending = false;
            return async (args: unknown) => {
              await hook();
              return v.call(t, args);
            };
          },
        });
      },
    });
  };

  test('読み取りに失敗した判定は保存しない', async () => {
    const flaky = withHook(async () => {
      throw new Error('injected read failure');
    });
    const first = await judged(flaky);
    expect(first.result).toMatchObject({ reason: 'parallel_conflict' });
    expect((await judged(flaky)).calls).toBeGreaterThan(0);
    expect((await judged(flaky)).calls).toBe(0);
  });

  test('判定の途中で計画が保存されたら、その判定は保存しない', async () => {
    const racing = withHook(() => savePlan(k(1), smallPlan([FILES[0]!], 'rewritten')));
    expect((await judged(racing)).calls).toBeGreaterThan(0);
    expect((await judged(racing)).calls).toBeGreaterThan(0);
    expect((await judged(racing)).calls).toBe(0);
  });

  test('判定の途中で除外を切り替えて戻しても、その判定は保存しない', async () => {
    const flip = withHook(async () => {
      await db.task.update({ where: { id: k(0) }, data: { autoRunExcluded: true } });
      await db.task.update({ where: { id: k(0) }, data: { autoRunExcluded: false } });
    });
    expect((await judged(flip)).calls).toBeGreaterThan(0);
    expect((await judged(flip)).calls).toBeGreaterThan(0);
    expect((await judged(flip)).calls).toBe(0);
  });
});

describe('作業ツリーに依存する判定は60秒で確かめ直す', () => {
  const write = (rel: string, text: string) => {
    mkdirSync(join(repoDir, rel, '..'), { recursive: true });
    writeFileSync(join(repoDir, rel), text);
  };

  test('import 関係: 60秒たつまでは使い回し、たったら確かめ直して判定し直す', async () => {
    write('src/opp/h.ts', 'export const x = 1;\n');
    write('src/cand/k.ts', "import { x } from '../opp/h';\nexport const y = x;\n");
    scene = await seedSmallTheme(['src/opp/h.ts'], [['src/cand/k.ts']]);
    await primed();

    // Nothing changed, 61 s later: only the import is re-asked.
    const before = importCalls;
    clock += WORKTREE_RECHECK_MS + 1_000;
    expect((await judged()).calls).toBe(0);
    expect(importCalls).toBeGreaterThan(before);

    write('src/cand/k.ts', 'export const y = 1;\n');
    expect((await judged()).calls).toBe(0);
    clock += WORKTREE_RECHECK_MS + 1_000;
    const after = await judged();
    expect(after.calls).toBeGreaterThan(0);
    expect(after.result).toEqual({ selected: scene.candidates[0]! });
  });

  test('フォルダの広さ: 30件以上になったら60秒後に判定し直す', async () => {
    write('src/shared/h.ts', 'export const h = 1;\n');
    scene = await seedSmallTheme(['src/shared/h.ts'], [['src/shared/k.ts']]);
    await primed();
    for (let i = 0; i < 30; i++) write(`src/shared/f${i}.ts`, '');
    expect((await judged()).calls).toBe(0);
    clock += WORKTREE_RECHECK_MS + 1_000;
    const after = await judged();
    expect(after.calls).toBeGreaterThan(0);
    expect(after.result).toEqual({ selected: scene.candidates[0]! });
  });
});
