/**
 * task-commit-subject.test
 *
 * The subjects the system commits for a task must pass the repository's
 * commitlint `subject-case` rule. Task 1792 ("Tauri の…") was blocked at commit
 * time because its subject started with a capitalised word (2026-12-05).
 */
import { describe, test, expect } from 'bun:test';
import { commitSafeTitle, taskCommitSubject } from './task-commit-subject';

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
