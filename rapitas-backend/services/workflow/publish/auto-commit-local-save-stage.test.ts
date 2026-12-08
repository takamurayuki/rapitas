/**
 * auto-commit-local-save-stage.test
 *
 * The local save commits with a subject commitlint accepts. Task 1792
 * ("Tauri の…") was blocked because the subject kept the capitalised title
 * (2026-12-05).
 */
import { describe, test, expect, mock } from 'bun:test';

mock.module('../publication-cancellation-guard', () => ({
  PUBLICATION_CANCELLED_ERROR: 'cancelled',
  publicationAborted: async () => false,
  isLatestExecutionCancelled: async () => false,
}));
mock.module('./workflow-auto-commit-binding', () => ({
  bindingDriftAfterCommit: async () => null,
  checkBindingBeforeCommit: async () => ({ drift: null, stable: null }),
  resolvePublishWorktree: async () => null,
  publishBindingDrift: async () => null,
}));

const { runLocalSaveStage } = await import('./auto-commit-local-save-stage');

describe('runLocalSaveStage', () => {
  test('commits a capitalised task title with a commitlint-safe subject', async () => {
    const messages: string[] = [];
    await runLocalSaveStage({
      taskId: 1792,
      taskTitle: 'Tauri の重いビルドを関係する変更のときだけ実行する',
      orchestrator: {} as never,
      gitCwd: '/tmp/wt',
      branchName: 'feature/t1792-x',
      targetBranch: 'develop',
      result: {} as never,
      deps: {
        saveTaskWorkLocally: async (p) => {
          messages.push(p.message);
          return { success: true, hash: 'abc', branch: 'feature/t1792-x', filesChanged: 1 };
        },
        logAutoCommit: async () => undefined,
      },
    });

    expect(messages).toEqual([
      'feat(task-1792): tauri の重いビルドを関係する変更のときだけ実行する',
    ]);
  });
});
