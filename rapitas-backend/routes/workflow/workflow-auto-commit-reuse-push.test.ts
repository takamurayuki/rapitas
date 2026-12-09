/**
 * workflow-auto-commit-reuse-push テスト
 *
 * 既存 PR を再利用する経路で、作業ブランチが必ず origin へ push されること、
 * および push 失敗が成功に化けないことを検証する(#10694: ci_repair の修正が
 * ローカルコミットのまま PR に届かなかった)。
 */
import { describe, expect, test, mock } from 'bun:test';

const levels: string[] = [];
const logged: Array<Record<string, unknown>> = [];
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (fields: Record<string, unknown>) => {
      logged.push(fields);
      levels.push('warn');
    },
    error: (fields: Record<string, unknown>) => {
      logged.push(fields);
      levels.push('error');
    },
    debug: () => {},
  }),
}));

const { pushExistingPrBranch } = await import('./workflow-auto-commit-reuse-push');

describe('pushExistingPrBranch', () => {
  test('pushes the given branch to origin from the given cwd', async () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const run = (args: string[], opts: { cwd: string }) => {
      calls.push({ args, cwd: opts.cwd });
      return Promise.resolve({});
    };
    const out = await pushExistingPrBranch('C:\\wt\\task-1002', 'bugfix/t1002-update-task', run);
    expect(out).toEqual({ success: true });
    expect(calls).toEqual([
      { args: ['push', 'origin', 'bugfix/t1002-update-task'], cwd: 'C:\\wt\\task-1002' },
    ]);
  });

  // The repo's pre-push hook typechecks the frontend and the backend before the
  // push leaves; that alone took over two minutes while two tasks ran, and the
  // old 120 s limit killed the push mid-hook (tasks 1813 and 1818, 2026-12-06).
  test('allows the pre-push typecheck time to finish (at least 10 minutes)', async () => {
    let timeout = 0;
    await pushExistingPrBranch('C:\\wt', 'b', (_args, opts) => {
      timeout = opts.timeout;
      return Promise.resolve({});
    });
    expect(timeout).toBeGreaterThanOrEqual(600_000);
  });

  test('a rejected push is reported as failure with the git message, never as success', async () => {
    const run = () => Promise.reject(new Error('! [rejected] non-fast-forward'));
    const out = await pushExistingPrBranch('C:\\wt\\task-1002', 'bugfix/t1002-update-task', run);
    expect(out.success).toBe(false);
    expect(out.error).toContain('non-fast-forward');
  });

  test('non-fast-forward rejection logs WARN, other failures stay ERROR', async () => {
    levels.length = 0;
    await pushExistingPrBranch('C:\wt', 'b', () =>
      Promise.reject(new Error('! [rejected] b -> b (non-fast-forward)')),
    );
    expect(levels).toEqual(['warn']);
    levels.length = 0;
    const out = await pushExistingPrBranch('C:\wt', 'b', () =>
      Promise.reject(new Error('fatal: Authentication failed')),
    );
    expect(out.success).toBe(false);
    expect(levels).toEqual(['error']);
  });
});

// The PR stage is the production caller: the output must reach its result.
mock.module('../../config', () => ({ prisma: {} }));
mock.module('../../services/github/pr-duplicate-guard', () => ({
  findOpenPrForTask: async () => ({ prNumber: 12, url: 'https://github.com/x/y/pull/12' }),
  claimPrCreationLock: async () => true,
  releasePrCreationLock: async () => {},
}));
mock.module('../../services/workflow/publication-cancellation-guard', () => ({
  PUBLICATION_CANCELLED_ERROR: 'cancelled',
  publicationAborted: async () => false,
}));
mock.module('../../services/workflow/github-outage/publish-wait', () => ({
  settlePrStagePublication: async () => {},
  publicationStateAfter: async () => 'normal',
  holdPublishWait: async () => true,
  holdCiRepairForOutage: async () => false,
}));
mock.module('../../services/workflow/auto-merge-notify', () => ({ notify: async () => {} }));

const { runPrCreationStage } = await import('../../services/workflow/publish/auto-commit-pr-stage');

describe('existing PR push failure', () => {
  const hookError = () =>
    Promise.reject(
      Object.assign(new Error('Command failed: git push origin b'), {
        stdout: '❌ Frontend typecheck failed\n',
        stderr: 'error: failed to push some refs\n',
      }),
    );

  test('existing PR push failure carries pushOutput', async () => {
    const result: import('../../services/workflow/publish/workflow-auto-commit-types').AutoCommitPRResult =
      {};

    await runPrCreationStage({
      taskId: 1,
      task: { title: 't' },
      verifyContent: '',
      orchestrator: {} as never,
      gitCwd: 'C:/wt',
      branchName: 'b',
      targetBranch: 'develop',
      result,
      deps: {
        countCommitsAhead: async () => 1,
        isNoChangeCompletion: () => false,
        pushExistingPrBranch: (cwd, branch) => pushExistingPrBranch(cwd, branch, hookError),
        logAutoPR: async () => {},
      },
    });

    expect(result.autoPRResult?.error).toContain('Command failed: git push origin b');
    expect(result.autoPRResult?.error).not.toContain('Frontend typecheck failed');
    expect(result.autoPRResult?.pushOutput).toContain('❌ Frontend typecheck failed');
  });

  test('the raw error object, with its unmasked streams, is never logged', async () => {
    const secret = `ghs_${'a'.repeat(36)}`;
    logged.length = 0;

    await pushExistingPrBranch('C:/wt', 'b', () =>
      Promise.reject(Object.assign(new Error('Command failed'), { stdout: secret, stderr: '' })),
    );

    const [fields] = logged;
    expect(fields.pushOutput).toBe('[stdout]\n[REDACTED]');
    expect((fields.err as { stdout?: string }).stdout).toBeUndefined();
  });
});
