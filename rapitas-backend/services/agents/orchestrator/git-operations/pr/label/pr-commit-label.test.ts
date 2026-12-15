/**
 * pr-commit-label テスト
 *
 * コミット件名の組から PR ラベルを決める規則をケースの表で固定する。
 * gh / git の呼び出し経路は pr-create-ops-label.test.ts が担当する。
 */
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { autoCommitSubjectsFor, decidePrLabel, type PrLabel } from './pr-commit-label';

const PR_TITLE = '[Task-7] ラベルを付ける';
const AUTO = 'feat(task-7): ラベルを付ける';

const cases: Array<[string, string[], PrLabel | null]> = [
  ['feat だけ', ['feat: a'], 'enhancement'],
  ['fix だけ', ['fix(api): a'], 'bug'],
  ['feat と fix が混在', ['fix: a', 'feat: b'], 'enhancement'],
  ['refactor と docs', ['docs: a', 'refactor: b'], 'refactor'],
  ['chore', ['chore: a'], 'chore'],
  ['ci', ['ci: a'], 'chore'],
  ['style', ['style: a'], 'chore'],
  ['build', ['build(deps): a'], 'chore'],
  ['chore・ci・style・build', ['chore: a', 'ci: b', 'style: c', 'build: d'], 'chore'],
  ['種類が読めない', ['update files', 'WIP', 'Fix: 大文字', 'fix:件名の前に空白なし'], null],
  ['空配列', [], null],
  ['空文字の件名', [''], null],
  ['Revert 形式', ['Revert "feat: a"'], null],
  ['組み込みキー', ['constructor: x', 'toString: y'], null],
  ['自動コミットと fix', [AUTO, 'fix(task-7): 直す'], 'bug'],
  ['自動コミットだけ', [AUTO], 'enhancement'],
  ['自動コミットだけが2件', [AUTO, AUTO], 'enhancement'],
  ['自動コミットと読めない件名', [AUTO, 'update files'], 'enhancement'],
  ['承認経路の自動コミットと fix', ['feat: ラベルを付ける', 'fix: a'], 'bug'],
  ['担当の別件名の feat と fix', ['feat(task-7): 別の件名', 'fix: a'], 'enhancement'],
  [
    '別タスク番号の自動コミット形式と fix',
    ['feat(task-8): ラベルを付ける', 'fix: a'],
    'enhancement',
  ],
  ['perf', ['perf: a'], 'performance'],
  ['perf と refactor', ['refactor: a', 'perf: b'], 'performance'],
  ['docs と test', ['test: a', 'docs: b'], 'docs'],
  ['test と chore', ['chore: a', 'test: b'], 'test'],
  ['revert', ['revert: a'], 'chore'],
  ['破壊的変更の印', ['feat!: a'], 'enhancement'],
  ['scope と破壊的変更の印', ['fix(db)!: a'], 'bug'],
];

describe('decidePrLabel', () => {
  test.each(cases)('%s', (_name, subjects, expected) => {
    expect(decidePrLabel(subjects, autoCommitSubjectsFor(PR_TITLE))).toBe(expected);
  });

  test('タスク名の空白の違いは自動コミットの一致に影響しないこと', () => {
    const auto = autoCommitSubjectsFor('[Task-7]  a   b \n c ');
    expect(decidePrLabel(['feat(task-7): a b c', 'fix: x'], auto)).toBe('bug');
  });
});

describe('autoCommitSubjectsFor', () => {
  test('タスク形式のタイトルから2形式の件名を返すこと', () => {
    expect(autoCommitSubjectsFor(PR_TITLE)).toEqual([AUTO, 'feat: ラベルを付ける']);
  });

  test('英大文字で始まるタイトルは、元の件名と commitlint 用の件名の両方を返すこと', () => {
    expect(autoCommitSubjectsFor('[Task-1792] Tauri のビルド')).toEqual([
      'feat(task-1792): Tauri のビルド',
      'feat: Tauri のビルド',
      'feat(task-1792): tauri のビルド',
      'feat: tauri のビルド',
    ]);
  });

  test('見出しが100文字を超えるタイトルは、切り詰めた件名も返すこと（task 1875）', () => {
    const title = 'あ'.repeat(120);
    const subjects = autoCommitSubjectsFor(`[Task-1875] ${title}`);
    const cut = `feat(task-1875): ${'あ'.repeat(82)}…`;
    expect(cut.length).toBe(100);
    expect(subjects).toContain(`feat(task-1875): ${title}`);
    expect(subjects).toContain(cut);
    // The system's own cut commit must not decide the label over a real fix commit.
    expect(decidePrLabel([cut, 'fix: x'], subjects)).toBe('bug');
  });

  test('形式外のタイトルは空配列を返すこと', () => {
    expect(autoCommitSubjectsFor('feat: a')).toEqual([]);
    expect(autoCommitSubjectsFor('')).toEqual([]);
    expect(autoCommitSubjectsFor('[Task-7] ')).toEqual([]);
  });
});

// 固定件名の形式が変わると自動コミットの除外が黙って効かなくなるため、生成元を固定する。
describe('自動コミットの件名テンプレート', () => {
  const backend = join(import.meta.dir, '../../../../../..');
  const read = (path: string): string => readFileSync(join(backend, path), 'utf8');

  // NOTE: Since 2026-12-05 the title goes through commitSafeTitle (commitlint
  // subject-case); autoCommitSubjectsFor rebuilds both forms.
  test('ワークフローの自動コミットが feat(task-N): <タスク名> を使うこと', () => {
    expect(read('services/workflow/publish/auto-commit-local-save-stage.ts')).toContain(
      'message: taskCommitSubject(taskId, p.taskTitle)',
    );
  });

  test('承認経路の自動コミットが feat: <タスク名> を使うこと', () => {
    expect(read('routes/agents/approvals/approve-handler.ts')).toContain(
      '`feat: ${commitSafeTitle(task.title)}`',
    );
  });
});
