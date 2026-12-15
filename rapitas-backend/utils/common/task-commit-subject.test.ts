/**
 * task-commit-subject.test
 *
 * The subjects the system commits for a task must pass the repository's
 * commitlint `subject-case` rule. Task 1792 ("Tauri の…") was blocked at commit
 * time because its subject started with a capitalised word (2026-12-05).
 */
import { describe, test, expect } from 'bun:test';
import {
  MAX_COMMIT_HEADER_CHARS,
  commitSafeTitle,
  fitCommitHeader,
  taskCommitSubject,
} from './task-commit-subject';

describe('commitSafeTitle', () => {
  test.each([
    [
      'Tauri の重いビルドを関係する変更のときだけ実行する',
      'tauri の重いビルドを関係する変更のときだけ実行する',
    ],
    ['CI のマージまでの時間を縮める', 'ci のマージまでの時間を縮める'],
    ['GitHub 連携を直す', 'github 連携を直す'],
    ['API と UI', 'api と UI'],
    ['「API」と「UI」', '「api」と「UI」'],
    ['差分0件の競合解消タスク', '差分0件の競合解消タスク'],
    ['tauri はそのまま', 'tauri はそのまま'],
    ['ラピの Rapi+ 表記', 'ラピの Rapi+ 表記'],
  ])('%s → %s', (title, expected) => {
    expect(commitSafeTitle(title)).toBe(expected);
  });
});

describe('taskCommitSubject', () => {
  test('builds the feat(task-N) subject from the safe title', () => {
    expect(taskCommitSubject(1792, 'Tauri の重いビルド')).toBe(
      'feat(task-1792): tauri の重いビルド',
    );
  });
});

// Task 1875 was blocked on 2026-12-09: its title made a 102-character header and
// @commitlint/config-conventional refuses a header over 100 (header-max-length).
describe('fitCommitHeader', () => {
  const TITLE_1875 =
    '検証のあとの手順（コミット・develop の取り込み・PR・CI・マージ）を検証タブのログから外し、タスクカードとワークフローの状態バッジで「いま何をしているか」を出す';

  test('the header of task 1875 fits in 100 characters', () => {
    const header = taskCommitSubject(1875, TITLE_1875);
    expect(`feat(task-1875): ${TITLE_1875}`.length).toBe(102);
    expect(header.length).toBe(MAX_COMMIT_HEADER_CHARS);
    expect(header.startsWith('feat(task-1875): 検証のあとの手順')).toBe(true);
    expect(header.endsWith('…')).toBe(true);
  });

  test.each([
    ['exactly at the limit', 'a'.repeat(100), 'a'.repeat(100)],
    ['one over the limit', 'a'.repeat(101), `${'a'.repeat(99)}…`],
    ['short', 'feat: 短い', 'feat: 短い'],
  ])('%s', (_label, header, expected) => {
    expect(fitCommitHeader(header)).toBe(expected);
  });

  test('does not cut a surrogate pair in half', () => {
    const header = `${'a'.repeat(98)}😀${'b'.repeat(5)}`;
    const fitted = fitCommitHeader(header);
    expect(fitted).toBe(`${'a'.repeat(98)}…`);
    expect(fitted.length).toBeLessThanOrEqual(MAX_COMMIT_HEADER_CHARS);
  });

  test('a trailing space before the ellipsis is dropped', () => {
    expect(fitCommitHeader(`${'a'.repeat(98)} ${'b'.repeat(5)}`)).toBe(`${'a'.repeat(98)}…`);
  });
});
