/**
 * requirement-intake-drift-deps.sqlite.test
 *
 * The [DOC] follow-up waits for the theme's feature and screen tasks. Real
 * SQLite and real task creation; only the dependency save is wrapped.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RequirementIntakeDeps } from './requirement-intake-types';
import { installSqliteJuryHarness } from '../workflow/jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

/** Runs just before a dependency save, to interleave another actor. */
let beforeSave: (() => Promise<void>) | undefined;
let saves = 0;

const realDependencies = await import('../task/task-dependencies');
const realSet = realDependencies.setPrerequisites;
mock.module('../task/task-dependencies', () => ({
  ...realDependencies,
  setPrerequisites: async (...args: Parameters<typeof realSet>) => {
    saves += 1;
    await beforeSave?.();
    return realSet(...args);
  },
}));

const { syncDriftDependencies } = await import('./requirement-intake-drift-deps');
const { runRequirementIntakeJob } = await import('./requirement-intake-job');
const { defaultRequirementIntakeDeps } = await import('./requirement-intake-defaults');
// The daily production entry (backlog-scheduler.ts), with no injected deps.
const { runBacklogJobNow } = await import('./backlog-scheduler');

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

async function addTheme(): Promise<number> {
  themeSeq += 1;
  const theme = await db.theme.create({
    data: { name: `drift-${themeSeq}`, workingDirectory: `/work/drift-${themeSeq}` },
  });
  return theme.id;
}

async function add(title: string, over: Record<string, unknown> = {}): Promise<number> {
  const task = await db.task.create({ data: { title, status: 'todo', themeId, ...over } });
  return task.id;
}

const addDoc = (over: Record<string, unknown> = {}) => add('[DOC] requirements.md', over);

async function link(taskId: number, dependsOnTaskId: number): Promise<void> {
  await db.taskDependency.create({ data: { taskId, dependsOnTaskId } });
}

async function depsOf(taskId: number): Promise<number[]> {
  const rows = await db.taskDependency.findMany({
    where: { taskId },
    orderBy: { dependsOnTaskId: 'asc' },
  });
  return rows.map((r) => r.dependsOnTaskId);
}

function runJob(over: Partial<RequirementIntakeDeps> = {}): Promise<number> {
  return runRequirementIntakeJob({
    ...defaultRequirementIntakeDeps(themeId),
    readRequirements: async () => DOC,
    readDesign: async () => null,
    hasProjectManifest: () => true,
    hasRuntimeConfigFile: async () => true,
    reportOutcome: async () => {},
    ...over,
  });
}

const findDoc = () =>
  db.task.findFirstOrThrow({ where: { themeId, title: { startsWith: '[DOC]' } } });

beforeEach(async () => {
  beforeSave = undefined;
  saves = 0;
  themeId = await addTheme();
});
afterAll(dispose);

describe('本番の入口', () => {
  test('入口: DOC の起票で F-01 と UI が依存に登録される', async () => {
    const f1 = await add('[F-01] ログイン');
    await add('[F-02] 一覧表示', { status: 'done' });
    const ui = await add('[UI] ログイン画面', { status: 'in-progress' });

    await runJob();

    expect(await depsOf((await findDoc()).id)).toEqual([f1, ui]);
  });

  test('入口: 新しい F-02 の起票で DOC の依存に足される', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rapitas-drift-daily-'));
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'requirements.md'), DOC);
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'rapitas.runtime.json'), '{}');
    // The daily run scans every theme, so only this one keeps a directory.
    await db.theme.updateMany({ data: { workingDirectory: null } });
    await db.theme.update({ where: { id: themeId }, data: { workingDirectory: dir } });
    const f1 = await add('[F-01] ログイン');
    const doc = await addDoc();
    await link(doc, f1);

    await runBacklogJobNow('requirement_intake', undefined, { source: 'scheduled' });

    const f2 = await db.task.findFirstOrThrow({
      where: { themeId, title: { startsWith: '[F-02]' } },
    });
    expect(await depsOf(doc)).toEqual([f1, f2.id]);
    rmSync(dir, { recursive: true, force: true });
  });

  test('DOC は除外状態で挿入し同期後に解除する', async () => {
    await add('[F-01] ログイン');
    await add('[F-02] 一覧表示');
    // Nothing but the INSERT can have excluded the row by the time of the save.
    const excludedAtSave: boolean[] = [];
    beforeSave = async () => {
      excludedAtSave.push((await findDoc()).autoRunExcluded);
    };

    await runJob();

    expect(excludedAtSave[0]).toBe(true);
    expect((await findDoc()).autoRunExcluded).toBe(false);
  });

  test('すべて完了なら依存は0件', async () => {
    await add('[F-01] ログイン', { status: 'done' });
    await add('[F-02] 一覧表示', { status: 'done' });
    await add('[UI] 一覧画面', { status: 'done' });

    await runJob();

    const doc = await findDoc();
    expect(await depsOf(doc.id)).toEqual([]);
    expect(doc.autoRunExcluded).toBe(false);
  });

  test('対象が無ければ依存0件で起票する', async () => {
    // Both features are filed but cancelled, and nothing has a description.
    await add('[F-01] ログイン', { status: 'cancelled' });
    await add('[F-02] 一覧表示', { status: 'cancelled' });

    await runJob();

    const doc = await findDoc();
    expect(await depsOf(doc.id)).toEqual([]);
    expect(doc.autoRunExcluded).toBe(false);
    expect(saves).toBe(0);
  });

  test('同期の失敗では除外を解除せず起票件数を保つ', async () => {
    await add('[F-01] ログイン');
    await add('[F-02] 一覧表示');
    beforeSave = async () => {
      throw new Error('db down');
    };

    expect(await runJob()).toBe(1);

    expect((await findDoc()).autoRunExcluded).toBe(true);
  });
});

describe('取り込みが途中で失敗した回', () => {
  test('入口: 取り込みが例外でも起票済みの機能は DOC の依存に入る', async () => {
    const f1 = await add('[F-01] ログイン');
    const doc = await addDoc();

    await runJob({
      countUnstartedTasks: async () => {
        throw new Error('count failed');
      },
    });

    expect(await depsOf(doc)).toEqual([f1]);
  });
});

describe('同期の境界', () => {
  test('DOC が無ければ何も書かない', async () => {
    await add('[F-01] ログイン');

    expect(await syncDriftDependencies(themeId)).toBe(true);
    expect(saves).toBe(0);
  });

  test('done と cancelled 以外は待つ', async () => {
    const blocked = await add('[F-01] a', { status: 'blocked' });
    const running = await add('[F-02] b', { status: 'in-progress' });
    await add('[F-03] c', { status: 'done' });
    await add('[F-04] d', { status: 'cancelled' });
    await add('無関係なタスク');
    const doc = await addDoc();

    await syncDriftDependencies(themeId);

    expect(await depsOf(doc)).toEqual([blocked, running]);
  });

  test('取り消された対象を外し手動の依存は残す', async () => {
    const cancelled = await add('[F-01] a', { status: 'cancelled' });
    const manual = await add('手動の依存', { status: 'cancelled' });
    const done = await add('[F-02] b', { status: 'done' });
    const doc = await addDoc();
    for (const id of [cancelled, manual, done]) await link(doc, id);

    await syncDriftDependencies(themeId);

    expect(await depsOf(doc)).toEqual([manual, done]);
  });

  test('分割と切り出しの後続も待つ', async () => {
    const root = await add('[F-01] a', { status: 'done' });
    const split = await add('後半', {
      status: 'done',
      description: `分割元: #${root} / 2\n\n本文`,
    });
    const carved = await add('範囲の切り出し', {
      description: `範囲の切り出し元: #${split} / 1\n\n本文`,
    });
    const doc = await addDoc();

    await syncDriftDependencies(themeId);

    expect(await depsOf(doc)).toEqual([carved]);
  });

  test('1行目の印だけを同じテーマでたどる', async () => {
    const root = await add('[F-01] a', { status: 'done' });
    await add('引用だけ', { description: `説明\n分割元: #${root} / 2` });
    const mine = themeId;
    themeId = await addTheme();
    const foreign = await add('[F-02] 別テーマ', { status: 'done' });
    themeId = mine;
    await add('別テーマの後続', { description: `分割元: #${foreign} / 2` });
    await add('親なし', { description: '分割元: #999999 / 2' });
    const a = await add('循環a');
    const b = await add('循環b', { description: `分割元: #${a} / 2` });
    await db.task.update({ where: { id: a }, data: { description: `分割元: #${b} / 2` } });
    const doc = await addDoc();

    await syncDriftDependencies(themeId);

    expect(await depsOf(doc)).toEqual([]);
  });

  test('全角括弧の機能番号も待つ', async () => {
    const f1 = await add('［F-01］ ログイン');
    const doc = await addDoc();

    await syncDriftDependencies(themeId);

    expect(await depsOf(doc)).toEqual([f1]);
  });

  test('着手済みの DOC は変えない', async () => {
    await add('[F-01] a');
    const researched = await addDoc({ workflowStatus: 'research_done' });
    const running = await addDoc({ status: 'in-progress' });

    expect(await syncDriftDependencies(themeId)).toBe(true);

    expect(await depsOf(researched)).toEqual([]);
    expect(await depsOf(running)).toEqual([]);
    expect(saves).toBe(0);
  });

  test('読み取り後の着手では書き換えない', async () => {
    await add('[F-01] a');
    const doc = await addDoc();
    beforeSave = async () => {
      await db.task.update({ where: { id: doc }, data: { workflowStatus: 'research_done' } });
    };

    expect(await syncDriftDependencies(themeId)).toBe(false);
    expect(await depsOf(doc)).toEqual([]);
  });

  test('読み取り後の依存変更では上書きしない', async () => {
    await add('[F-01] a');
    const manual = await add('手動の依存');
    const doc = await addDoc();
    beforeSave = () => link(doc, manual);

    expect(await syncDriftDependencies(themeId)).toBe(false);
    expect(await depsOf(doc)).toEqual([manual]);
  });

  test('2回目の同期は何も書かない', async () => {
    const f1 = await add('[F-01] a');
    const doc = await addDoc();

    await syncDriftDependencies(themeId);
    await syncDriftDependencies(themeId);

    expect(await depsOf(doc)).toEqual([f1]);
    expect(saves).toBe(1);
  });

  test('循環する候補だけを外す', async () => {
    const waitsForDoc = await add('[F-01] a');
    const free = await add('[F-02] b');
    const doc = await addDoc();
    await link(waitsForDoc, doc);

    expect(await syncDriftDependencies(themeId)).toBe(true);

    expect(await depsOf(doc)).toEqual([free]);
  });
});
