/**
 * file-split-units.test（#1632）: 宣言ファイルからの部の作成と、実装の変更の検出を確かめる。
 * 検出は git と存在確認を注入し、DB は共通の fixture で置き換える。
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { filesIn, resetState, state, TASK_ID } from './file-split-fixture';

const { buildSubsystemParts, fileSplitReasons } = await import('../subsystem-parts');
const { detectImplementationProgress } = await import('../implementation-progress');

const parts = (files: string[], criteria = ['条件A', '条件B']) =>
  buildSubsystemParts({ taskId: TASK_ID, title: 'T', files, criteria });

describe('fileSplitReasons', () => {
  test.each([
    [25, 2, []],
    [26, 2, ['over_hard_limit']],
    [3, 3, ['subsystem_limit']],
    [26, 3, ['over_hard_limit', 'subsystem_limit']],
    [0, 0, []],
  ])('%iファイル・%iまとまり → %j', (fileCount, subsystemCount, expected) => {
    expect(fileSplitReasons({ fileCount, subsystemCount })).toEqual(expected);
  });
});

describe('buildSubsystemParts', () => {
  test('製品ファイルが無ければ部を作らない', () => {
    expect(parts(['docs/a.md', 'rapitas-backend/services/x/__tests__/a.test.ts'])).toEqual([]);
  });

  test('まとまりが1つなら1部だけで、分けられない', () => {
    expect(parts(filesIn('alpha', 26))).toHaveLength(1);
  });

  test('2まとまりは宣言順に2部、後続は前の部を待ち、担当ファイルの条件を持つ', () => {
    const out = parts([...filesIn('beta', 2), ...filesIn('alpha', 2)]);
    expect(out.map((p) => p.title)).toEqual([
      'T（1部目: rapitas-backend/services/beta）',
      'T（2部目: rapitas-backend/services/alpha）',
    ]);
    expect(out[0].acceptanceCriteria).toEqual([]);
    expect(out[1].dependsOn).toEqual([0]);
    expect(out[1].acceptanceCriteria[0]).toContain('rapitas-backend/services/alpha/f1.ts');
    expect(out[1].scope).toContain('条件A / 条件B');
  });

  test('テストは同じまとまりの部へ、該当の無い文書は1部目へ入る', () => {
    const test2 = 'rapitas-backend/services/beta/__tests__/b.test.ts';
    const out = parts([...filesIn('alpha', 1), ...filesIn('beta', 1), test2, 'docs/x.md']);
    expect(out[1].files).toContain(test2);
    expect(out[0].files).toContain('docs/x.md');
    expect(out.flatMap((p) => p.files)).toHaveLength(4);
  });

  test('6まとまりは5部に折り込み、どの部にも目的の id が付く', () => {
    const files = ['a', 'b', 'c', 'd', 'e', 'f'].flatMap((s) => filesIn(s, 1));
    const out = parts(files);
    expect(out).toHaveLength(5);
    expect(out.every((p) => p.purposeIds.length > 0)).toBe(true);
    expect(out[4].files).toHaveLength(2);
  });

  test('同じ入力なら同じ部（再実行で題名が変わらない）', () => {
    const files = [...filesIn('alpha', 3), ...filesIn('beta', 3)];
    expect(parts(files)).toEqual(parts(files));
  });
});

describe('detectImplementationProgress', () => {
  beforeEach(resetState);
  const probes = (o: { usable?: boolean; base?: string | null; diff?: () => unknown[] } = {}) => ({
    usable: () => o.usable ?? true,
    resolveBase: async () => (o.base === undefined ? 'abc' : o.base),
    diff: async () => (o.diff ? o.diff() : []),
  });

  test('作業用の場所のセッションが無ければ none', async () => {
    expect(await detectImplementationProgress(TASK_ID, probes())).toBe('none');
  });

  test('変更が0件なら none、1件以上なら present', async () => {
    state.worktree = '/wt';
    expect(await detectImplementationProgress(TASK_ID, probes())).toBe('none');
    const changed = probes({ diff: () => [{ filename: 'a.ts' }] });
    expect(await detectImplementationProgress(TASK_ID, changed)).toBe('present');
  });

  test.each([
    ['作業用の場所が削除済み', { usable: false }],
    ['基準のブランチが解決できない', { base: null }],
    [
      'git が失敗する',
      {
        diff: () => {
          throw new Error('git failed');
        },
      },
    ],
  ])('%sなら unknown', async (_name, o) => {
    state.worktree = '/wt';
    expect(await detectImplementationProgress(TASK_ID, probes(o))).toBe('unknown');
  });

  test('DB の読み取りに失敗したら none ではなく unknown', async () => {
    state.sessionFails = true;
    expect(await detectImplementationProgress(TASK_ID, probes())).toBe('unknown');
  });
});
