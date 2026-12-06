/**
 * workflow-auto-commit-reuse-push テスト
 *
 * 既存 PR を再利用する経路で、作業ブランチが必ず origin へ push されること、
 * および push 失敗が成功に化けないことを検証する(#10694: ci_repair の修正が
 * ローカルコミットのまま PR に届かなかった)。
 */
import { describe, expect, test, mock } from 'bun:test';

const levels: string[] = [];
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: () => levels.push('warn'),
    error: () => levels.push('error'),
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
