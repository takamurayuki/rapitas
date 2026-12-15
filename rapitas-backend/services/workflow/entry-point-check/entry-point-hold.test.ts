/**
 * entry-point-hold.test
 *
 * The I/O side of the production-entry check: what passes, what is returned,
 * once per row, and what happens when a read or the record fails.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { EntryPointCheckDeps } from './entry-point-deps';
import { ENTRY_TEST, PART_ONLY_TEST, PLAN_1898, createFakeDb } from './entry-point-check.fixtures';

const db = createFakeDb();
const silent = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../../config/logger', () => ({ createLogger: silent }));
mock.module('../../../config', () => ({ prisma: db.prisma }));
mock.module('../../../config/database', () => ({
  prisma: db.prisma,
  ensureDatabaseConnection: async () => {},
}));

const { defaultEntryPointCheckDeps } = await import('./entry-point-deps');
const { runEntryPointCheck, buildEntryPointHoldSection } = await import('./entry-point-hold');

let content = PART_ONLY_TEST;
let changes = [{ filename: 'a/x.test.ts', status: 'modified' }];
const resumed: string[] = [];

// The real DB reads, hold transaction and skip record; git and disk are replaced.
const deps = (over: Partial<EntryPointCheckDeps> = {}): EntryPointCheckDeps => ({
  ...defaultEntryPointCheckDeps(),
  findWorktree: async () => '/wt',
  changedFiles: async () => changes,
  readTestFile: async () => content,
  entryStatus: async () => 'plan_approved',
  resume: async (_taskId, entry) => {
    resumed.push(entry);
  },
  ...over,
});
const check = (over?: Partial<EntryPointCheckDeps>) => runEntryPointCheck(1, deps(over));
const skips = () => db.state.events.map((e) => JSON.parse(e.payload).reason as string);
const table = (...entries: string[]) =>
  `## 本番の入口\n| 部品 | 本番の入口 | 確かめるテストの名前 |\n| --- | --- | --- |\n${entries
    .map((entry, i) => `| \`part${i}\` | ${entry} | テスト${i} |`)
    .join('\n')}\n`;
const returnedRows = () =>
  db.state.transitions.flatMap((t) => JSON.parse(t.metadata!).rows as Array<{ entry: string }>);
const boom = async () => {
  throw new Error('timeout');
};

beforeEach(() => {
  db.state.status = 'in_progress';
  db.state.plan = PLAN_1898;
  db.state.transitions.length = 0;
  db.state.events.length = 0;
  db.state.failCreate = false;
  content = PART_ONLY_TEST;
  changes = [{ filename: 'a/x.test.ts', status: 'modified' }];
  resumed.length = 0;
});

describe('境界の表', () => {
  test('入口の関数名があれば通す', async () => {
    content = ENTRY_TEST;
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(db.state.transitions).toEqual([]);
    expect(db.state.events).toEqual([]);
  });

  test('部品だけを呼ぶテストは返す', async () => {
    expect(await check()).toEqual({ verdict: 'stop', entryStatus: 'plan_approved' });
    expect(db.state.status).toBe('plan_approved');
    expect(resumed).toEqual(['plan_approved']);
    expect(returnedRows()).toEqual([
      expect.objectContaining({
        component: '`VERIFY_CLAIM_GUIDANCE_JA`',
        entry: expect.stringContaining('buildFullInstruction'),
        test: '`ワークフロー無効モードの指示にも置換で埋めない指示が入る`',
      }),
    ]);
    const section = await buildEntryPointHoldSection(1, 'ja');
    for (const part of ['VERIFY_CLAIM_GUIDANCE_JA', 'buildFullInstruction', '無効モードの指示']) {
      expect(section).toContain(part);
    }
    expect(await buildEntryPointHoldSection(1, 'en')).toContain('Rows held before the verifier');
  });

  test('入口ファイルの import があれば通す', async () => {
    db.state.plan = table('`workflow-handlers-resume-dispatch.ts`');
    content = "import { a } from './workflow-handlers-resume-dispatch';";
    expect(await check()).toEqual({ verdict: 'proceed' });
  });

  test('名前の無い行は確かめず記録する', async () => {
    db.state.plan = table('画面の保存ボタン', '`POST /x`');
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(skips()).toEqual(['no_checkable_name']);
    expect(JSON.parse(db.state.events[0]!.payload).rows).toHaveLength(2);
    expect(db.state.events[0]!.eventType).toBe('entry_point_check_skipped');
  });

  test.each([
    ['表が無い', '# 計画\n本文'],
    ['不正', '## 本番の入口\n本文だけ'],
    ['全行が該当なし', table('該当なし（文書だけ）')],
    ['空', ''],
  ])('使える表が無ければ通す: %s', async (_label, plan) => {
    db.state.plan = plan;
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(db.state.transitions).toEqual([]);
  });

  test('使える表が無ければ通す: 計画が null', async () => {
    expect(await check({ readPlan: async () => null })).toEqual({ verdict: 'proceed' });
  });

  test.each([
    ['0件', []],
    ['削除だけ', [{ filename: 'a/x.test.ts', status: 'deleted' }]],
    ['製品だけ', [{ filename: 'a/x.ts', status: 'modified' }]],
  ])('テストが無い差分は coverage に任せる: %s', async (_label, files) => {
    changes = files;
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(db.state.transitions).toEqual([]);
  });

  test.each([
    ['plan_unreadable', { readPlan: boom }],
    ['status_unreadable', { readStatus: boom }],
    ['worktree_unavailable', { findWorktree: boom }],
    ['worktree_unavailable', { findWorktree: async () => null }],
    ['diff_unreadable', { changedFiles: boom }],
    ['test_unreadable', { readTestFile: boom }],
  ])('読めない入力は記録して通す: %s', async (reason, over) => {
    expect(await check(over)).toEqual({ verdict: 'proceed' });
    expect(skips()).toEqual([reason]);
    expect(db.state.transitions).toEqual([]);
  });

  test('読めない入力は記録して通す: 記録そのものも失敗', async () => {
    expect(await check({ readPlan: boom, recordSkip: boom })).toEqual({ verdict: 'proceed' });
  });

  test('同じ行は2回返さない', async () => {
    await check();
    db.state.status = 'in_progress';
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(db.state.status).toBe('in_progress');
    expect(db.state.transitions).toHaveLength(1);
  });

  test('返却の記録が読めなければ返さない', async () => {
    db.state.transitions.push({
      taskId: 1,
      cause: 'entry_point_hold',
      toStatus: 'plan_approved',
      metadata: 'not json',
    });
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(db.state.status).toBe('in_progress');
  });
});

describe('割り込みと失敗', () => {
  test('未返却の行だけを理由に返す', async () => {
    db.state.plan = table('`first`');
    await check();
    db.state.status = 'in_progress';
    db.state.plan = table('`first`', '`second`');
    expect((await check()).verdict).toBe('stop');
    expect(JSON.parse(db.state.transitions[1]!.metadata!).rows).toEqual([
      expect.objectContaining({ entry: '`second`' }),
    ]);
  });

  test('二重実行でも返却は1回', async () => {
    const results = await Promise.all([check(), check()]);
    expect(db.state.transitions).toHaveLength(1);
    expect(results.filter((r) => r.verdict === 'stop' && r.entryStatus)).toHaveLength(1);
    expect(resumed).toHaveLength(1);
    // The loser must not start the verifier over the task the winner returned.
    expect(results.map((r) => r.verdict)).toEqual(['stop', 'stop']);
  });

  test('状態が動いていたら書かない', async () => {
    const result = await check({
      entryStatus: async () => {
        db.state.status = 'awaiting_question';
        return 'plan_approved';
      },
    });
    expect(result).toEqual({ verdict: 'stop' });
    expect(db.state.status).toBe('awaiting_question');
    expect(db.state.transitions).toEqual([]);
  });

  test('進行中でないタスクは確かめない', async () => {
    db.state.status = 'awaiting_question';
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(db.state.transitions).toEqual([]);
  });

  test('記録できなければ返さない', async () => {
    db.state.failCreate = true;
    expect(await check()).toEqual({ verdict: 'proceed' });
    expect(db.state.status).toBe('in_progress');
    expect(db.state.transitions).toEqual([]);
    expect(resumed).toEqual([]);
  });

  test('再開に失敗しても検証役を起こさない', async () => {
    expect((await check({ resume: boom })).verdict).toBe('stop');
  });
});

describe('理由の節の期限', () => {
  const later = (cause: string, toStatus: string) =>
    db.state.transitions.push({ taskId: 1, cause, toStatus, metadata: '{}' });

  test.each([
    ['verify_repair', 'plan_approved'],
    ['file_saved:x', 'verify_done'],
    ['file_saved:plan', 'plan_created'],
  ])('後に %s → %s があれば出さない', async (cause, toStatus) => {
    await check();
    later(cause, toStatus);
    expect(await buildEntryPointHoldSection(1, 'ja')).toBe('');
  });

  test('実装の遷移が挟まっても出し、保留が無ければ空', async () => {
    expect(await buildEntryPointHoldSection(1, 'ja')).toBe('');
    await check();
    later('phase_completed:implementer', 'in_progress');
    expect(await buildEntryPointHoldSection(1, 'ja')).toContain('buildFullInstruction');
  });
});

test('理由の節は読み取りに失敗しても空で返す', async () => {
  const original = db.prisma.workflowTransition.findMany;
  db.prisma.workflowTransition.findMany = boom as never;
  try {
    expect(await buildEntryPointHoldSection(1, 'ja')).toBe('');
  } finally {
    db.prisma.workflowTransition.findMany = original;
  }
});
