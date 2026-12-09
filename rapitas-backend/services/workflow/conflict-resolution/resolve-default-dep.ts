/**
 * Production wiring for strategy resolution
 *
 * Builds the `resolveByStrategy` dependency used by the pre-PR base sync: the
 * strategy resolver backed by real git and the resolved-merge verifier.
 * Not responsible for deciding when to run it (pre-pr-base-sync.ts).
 */
import type { StrategyResult } from './resolve-strategies';

/**
 * Resolve the in-progress merge in `gitCwd` by strategy (lazy imports keep tests light).
 *
 * @param p - Worktree, task id and optional session id / 入力
 * @returns Strategy outcome / 結果
 */
export async function resolveByStrategyDefault(p: {
  gitCwd: string;
  taskId: number;
  sessionId?: number;
}): Promise<StrategyResult> {
  const [{ resolveByStrategy }, { createResolvedVerifier }, { runGitCommand }] = await Promise.all([
    import('./resolve-strategies'),
    import('./resolve-verify'),
    import('../../github/git-exec'),
  ]);
  const verify = createResolvedVerifier({
    taskId: p.taskId,
    cwd: p.gitCwd,
    sessionId: p.sessionId,
  });
  return resolveByStrategy({ cwd: p.gitCwd, runGit: runGitCommand, verify });
}

/**
 * Detail for a strategy outcome that must stop the base sync (no aux fallback).
 *
 * @param result - Strategy outcome, or null when none ran / 型別解消の結果
 * @param conflicts - Number of conflicted files / 競合件数
 * @returns The stop detail, or null when the sync may continue / 停止理由
 */
export function strategyStopDetail(
  result: StrategyResult | null | undefined,
  conflicts: number,
): string | null {
  if (result?.status === 'rolled_back') {
    return `型別解消の結果が検証に通らず、解消前の状態へ戻しました（競合 ${conflicts} 件）`;
  }
  if (result?.status === 'rollback_failed') {
    return `型別解消の巻き戻しを確認できませんでした。作業ツリーの確認が必要です（競合 ${conflicts} 件）`;
  }
  return null;
}
