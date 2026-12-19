/**
 * requirement-intake-drift-hold.sqlite.test
 *
 * An existing [DOC] task must not be selectable between the filing of a feature
 * task and the dependency sync. Real SQLite, real task creation and selection.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { RequirementIntakeDeps } from './requirement-intake-types';
import { installSqliteJuryHarness } from '../workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

// Every hold write passes through here: a query extension, because replacing a
// method on a Prisma delegate does not intercept the calls made through it.
let holdWrites = 0;
let beforeHoldWrite: (() => Promise<void>) | undefined;
const hooked = db.$extends({
  query: {
    task: {
      async updateMany({ args, query }) {
        if (args.data.autoRunExcluded === true && args.data.labels !== undefined) {
          holdWrites += 1;
          await beforeHoldWrite?.();
        }
        return query(args);
      },
    },
  },
});
mock.module('../../config/database', () => ({
  prisma: hooked,
  ensureDatabaseConnection: async () => {},
}));

let failPrerequisiteRead = false;
const realDependencies = await import('../task/task-dependencies');
const realList = realDependencies.listPrerequisites;
mock.module('../task/task-dependencies', () => ({
  ...realDependencies,
  listPrerequisites: async (taskId: number) => {
    if (failPrerequisiteRead) throw new Error('read failed');
    return realList(taskId);
  },
}));

const { runRequirementIntakeJob } = await import('./requirement-intake-job');
const { defaultRequirementIntakeDeps } = await import('./requirement-intake-defaults');
const { fetchSelectionCandidates } = await import('../workflow/auto-run/tick/candidate-query');
const { holdUnstartedDocs, releaseDriftHold } = await import('./requirement-intake-drift-hold');
const { syncDriftDependencies } = await import('./requirement-intake-drift-deps');
const { readClaimDecision } = await import('../workflow/queue-dequeue-candidate-decision');

const DOC = [
  '# 機能要件',
  '- [F-01] ログイン',
  '  出力: セッション',
  '- [F-02] 一覧表示',
  '  出力: 一覧',
  '# 受け入れ基準',
  '- [F-01] Given 未ログイン When 認証 Then セッションが作られる',
  '- [F-02] Given ログイン済み When 一覧を開く Then 一覧が表示される',
  '# 画面導線',
  '- [F-01] /login のログインボタンを押す → セッションが作られる',
  '- [F-02] /list の一覧タブを開く → 一覧が表示される',
  '# 前提と未決事項',
  '- 同時接続数は未確認。暫定100人とする（決める人: PO）',
].join('\n');

let themeSeq = 0;
let themeId = 0;

async function add(title: string, over: Record<string, unknown> = {}): Promise<number> {
  const task = await db.task.create({ data: { title, status: 'todo', themeId, ...over } });
  return task.id;
}

const addDoc = (over: Record<string, unknown> = {}) => add('[DOC] requirements.md', over);

const read = (id: number) => db.task.findUniqueOrThrow({ where: { id } });

async function depsOf(taskId: number): Promise<number[]> {
  const rows = await db.taskDependency.findMany({
    where: { taskId },
    orderBy: { dependsOnTaskId: 'asc' },
  });
  return rows.map((r) => r.dependsOnTaskId);
}

const f2Filed = () => db.task.findFirst({ where: { themeId, title: { startsWith: '[F-02]' } } });

function jobDeps(over: Partial<RequirementIntakeDeps> = {}): RequirementIntakeDeps {
  return {
    ...defaultRequirementIntakeDeps(themeId),
    readRequirements: async () => DOC,
    readDesign: async () => null,
    hasProjectManifest: () => true,
    hasRuntimeConfigFile: async () => true,
    reportOutcome: async () => {},
    ...over,
  };
}

const runJob = (over: Partial<RequirementIntakeDeps> = {}) =>
  runRequirementIntakeJob(jobDeps(over));

beforeEach(async () => {
  failPrerequisiteRead = false;
  holdWrites = 0;
  beforeHoldWrite = undefined;
  themeSeq += 1;
  const theme = await db.theme.create({
    data: { name: `hold-${themeSeq}`, workingDirectory: `/work/hold-${themeSeq}` },
  });
  themeId = theme.id;
});
afterAll(dispose);

describe('本番の入口', () => {
  test('入口: 起票から同期までの間は既存の DOC が選定されない', async () => {
    await add('[F-01] ログイン', { status: 'done' });
    const doc = await addDoc();
    const real = defaultRequirementIntakeDeps(themeId);
    const selectable: number[][] = [];

    await runJob({
      createTask: async (payload) => {
        const task = await real.createTask(payload);
        const candidates = await fetchSelectionCandidates(db as never, themeId, []);
        selectable.push(candidates.map((c) => c.id));
        return task;
      },
    });

    expect(selectable.length).toBeGreaterThan(0);
    expect(selectable.some((ids) => ids.includes(doc))).toBe(false);
  });
});

const marks = async (id: number): Promise<string[]> =>
  (JSON.parse((await read(id)).labels) as string[]).filter((l) => l.startsWith('drift-sync-hold:'));

const held = (over: Record<string, unknown> = {}) =>
  addDoc({ autoRunExcluded: true, labels: '["drift-sync-hold:1"]', ...over });

const personSets = (taskId: number) =>
  db.assistantAction.create({
    data: { taskId, capabilityId: 'decision-inbox.invalidate', status: 'executed' },
  });

describe('入口: 保留の解除', () => {
  test('入口: 起票と同期の後は保留が解除され依存が残る', async () => {
    const f1 = await add('[F-01] ログイン', { status: 'done' });
    const doc = await addDoc();

    expect(await runJob()).toBe(1);

    const f2 = await f2Filed();
    expect(await depsOf(doc)).toEqual([f2!.id]);
    expect(f1).not.toBe(f2!.id);
    expect((await read(doc)).autoRunExcluded).toBe(false);
    expect(await marks(doc)).toEqual([]);
  });

  test('残った保留は次の取り込みで解除する', async () => {
    await add('[F-01] ログイン', { status: 'done' });
    await add('[F-02] 一覧表示', { status: 'done' });
    const unstarted = await held();
    const started = await held({ status: 'in-progress' });

    await runJob();

    for (const id of [unstarted, started]) {
      expect((await read(id)).autoRunExcluded).toBe(false);
      expect(await marks(id)).toEqual([]);
    }
    expect(await depsOf(started)).toEqual([]);
  });
});

describe('保留の境界', () => {
  test('DOC が無ければ保留せず起票する', async () => {
    const f1 = await add('[F-01] ログイン', { status: 'done' });

    await runJob();

    expect(await f2Filed()).not.toBeNull();
    expect(holdWrites).toBe(0);
    expect((await read(f1)).labels).toBe('[]');
  });

  test('対象がすべて完了したら保留は解除される', async () => {
    await add('[F-01] a', { status: 'done' });
    const doc = await addDoc();
    await holdUnstartedDocs(themeId);
    expect((await read(doc)).autoRunExcluded).toBe(true);

    await syncDriftDependencies(themeId);

    expect((await read(doc)).autoRunExcluded).toBe(false);
    expect(await marks(doc)).toEqual([]);
  });

  test('人が除外した DOC は解除しない', async () => {
    await add('[F-01] a');
    const doc = await addDoc({ autoRunExcluded: true });

    await holdUnstartedDocs(themeId);
    expect(await marks(doc)).toEqual([]);
    await syncDriftDependencies(themeId);

    expect((await read(doc)).autoRunExcluded).toBe(true);
  });

  test('保留中の人の除外は解除しない', async () => {
    const doc = await addDoc();
    await holdUnstartedDocs(themeId);
    await personSets(doc);

    await releaseDriftHold(doc);

    expect((await read(doc)).autoRunExcluded).toBe(true);
    expect(await marks(doc)).toEqual([]);
  });

  test('保留と解除で他のラベルを保つ', async () => {
    const doc = await addDoc({ labels: '["supervisor-pick"]' });
    const garbled = await addDoc({ labels: 'not json' });

    await holdUnstartedDocs(themeId);
    expect(await marks(doc)).toHaveLength(1);
    await syncDriftDependencies(themeId);

    expect((await read(doc)).labels).toBe('["supervisor-pick"]');
    expect((await read(garbled)).labels).toBe('[]');
  });

  test('読み取り後の着手は保留しない', async () => {
    const doc = await addDoc();
    beforeHoldWrite = async () => {
      await db.task.update({ where: { id: doc }, data: { status: 'in-progress' } });
    };

    await holdUnstartedDocs(themeId);

    expect(holdWrites).toBe(1);
    expect((await read(doc)).autoRunExcluded).toBe(false);
    expect(await marks(doc)).toEqual([]);
  });

  test('保留に失敗したら機能を起票しない', async () => {
    await add('[F-01] ログイン', { status: 'done' });
    const doc = await addDoc();
    beforeHoldWrite = async () => {
      throw new Error('write failed');
    };

    expect(await runJob()).toBe(0);

    expect(await f2Filed()).toBeNull();
    expect((await read(doc)).autoRunExcluded).toBe(false);
  });

  test('依存の読み取り失敗では保留を残す', async () => {
    const f1 = await add('[F-01] ログイン', { status: 'done' });
    const doc = await addDoc();
    await db.taskDependency.create({ data: { taskId: doc, dependsOnTaskId: f1 } });
    failPrerequisiteRead = true;

    expect(await runJob()).toBe(1);

    expect(await depsOf(doc)).toEqual([f1]);
    expect((await read(doc)).autoRunExcluded).toBe(true);
    expect(await marks(doc)).toHaveLength(1);
  });

  test('2回目の同期は何も書かない', async () => {
    await add('[F-01] a');
    const doc = await addDoc();
    await holdUnstartedDocs(themeId);
    await syncDriftDependencies(themeId);
    const first = await read(doc);

    await syncDriftDependencies(themeId);

    expect((await read(doc)).updatedAt).toEqual(first.updatedAt);
    expect(first.autoRunExcluded).toBe(false);
  });

  test('保留中の DOC は取得の直前確認でも拒まれる', async () => {
    const doc = await addDoc();
    await holdUnstartedDocs(themeId);

    const decision = await readClaimDecision(doc);

    expect(decision.blocked).toBe(true);
    expect(decision.reason).toBe('auto_run_excluded');
  });
});
