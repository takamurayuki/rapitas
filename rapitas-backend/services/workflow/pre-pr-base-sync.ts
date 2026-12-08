/**
 * PrePrBaseSync
 *
 * Merges the up-to-date base branch (origin/<base>) into the task's own
 * worktree branch RIGHT BEFORE the auto-PR is created, so drift against base is
 * caught while the task's context is still at hand instead of surfacing later
 * as a post-merge conflict task (task 573: PRs #338/#358/#363 all conflicted
 * because each branched from a stale develop). Real conflicts are resolved
 * in-place by a single bounded aux-AI call; unresolvable ones abort the merge
 * and the caller withholds PR creation.
 * Not responsible for commit/push/PR execution — see workflow-auto-commit.ts.
 */
import { createLogger } from '../../config/logger';
import { settleGeneratedConflicts, type RunNode } from './pre-pr-base-sync-generated';
import { resolveConflictsWithAuxCli } from './pre-pr-base-sync-aux-cli';
import { clearNextBuildCaches } from './pre-pr-base-sync-caches';
import type { StrategyResult } from './conflict-resolution/resolve-strategies';
import {
  resolveByStrategyDefault,
  strategyStopDetail,
} from './conflict-resolution/resolve-default-dep';

// NOTE: Re-exported so existing importers keep working after the split.
export { resolveConflictsWithAuxCli };

const log = createLogger('workflow:pre-pr-base-sync');

/** Terminal classification of one base-sync attempt. */
export type BaseSyncStatus =
  | 'skipped' // infra failure (fetch/merge setup) with no conflicts — fail-open, PR proceeds
  | 'clean' // base merged cleanly (or already up to date); re-verify OK when needed
  | 'resolved' // real conflicts resolved by the injected resolver; re-verify OK
  | 'conflict_unresolved' // conflicts remain — merge aborted, PR must be withheld
  | 'reverify_failed'; // merge landed but lint/typecheck re-verification failed

export interface BaseSyncResult {
  status: BaseSyncStatus;
  /** Files the merge changed on the branch (0 = already up to date). */
  changedFiles: number;
  /** Conflicting files when the merge stopped on content conflicts. */
  conflicts: string[];
  /** Human-readable detail (kept OUT of completion-classification error blobs). */
  detail: string;
}

/** Injected side-effect boundary — production defaults live in this module. */
export interface BaseSyncDeps {
  /** Run a git command in a cwd and return trimmed stdout (throws on non-zero). */
  runGit: (args: string[], cwd: string, opts?: { skipLog?: boolean }) => Promise<string>;
  /** Resolve the listed conflicted files in-place; true = resolved & committed. */
  resolveConflicts: (p: {
    gitCwd: string;
    taskId: number;
    baseBranch: string;
    conflicts: string[];
  }) => Promise<boolean>;
  /** Lightweight lint/typecheck re-verification; true = gate open. */
  runVerify: (taskId: number, gitCwd: string, sessionId?: number) => Promise<boolean>;
  /** Runs `node <args>`; regenerates conflicted generated files (default: real node). */
  runNode?: RunNode;
  /** Type-based (a)/(b) resolution run before the aux AI (task 1827); absent = skipped. */
  resolveByStrategy?: (p: {
    gitCwd: string;
    taskId: number;
    sessionId?: number;
  }) => Promise<StrategyResult>;
}

/** Build the production deps (lazy imports keep the test module graph light). */
async function defaultDeps(): Promise<BaseSyncDeps> {
  const { runGitCommand } = await import('../github/git-exec');
  return {
    runGit: (args, cwd, opts) => runGitCommand(args, cwd, opts),
    resolveConflicts: resolveConflictsWithAuxCli,
    resolveByStrategy: resolveByStrategyDefault,
    runVerify: async (taskId, gitCwd, sessionId) => {
      const { runVerificationGate } = await import('../agents/verification/verification-gate');
      const gate = await runVerificationGate(taskId, gitCwd, sessionId);
      return gate.ok;
    },
  };
}

/** Count the files the (now committed) merge changed on the branch. */
async function countMergeChangedFiles(
  runGit: BaseSyncDeps['runGit'],
  cwd: string,
): Promise<number> {
  try {
    const out = await runGit(['diff', '--name-only', 'ORIG_HEAD..HEAD'], cwd);
    return out.split('\n').filter((s) => s.trim().length > 0).length;
  } catch {
    // Unknown count — report 1 so the caller still re-verifies (conservative).
    return 1;
  }
}

/**
 * Fetch origin/<base> and merge it into the task worktree's current branch
 * before PR creation. Never throws — every outcome is a discriminated
 * {@link BaseSyncResult} so the shared auto-PR path can fail open on infra
 * errors and fail closed only on real conflicts / re-verification failures.
 *
 * @param p - gitCwd (task worktree), base branch, task id, optional session id and dep overrides / 入力一式
 * @returns Discriminated sync outcome / 取り込み結果
 */
export async function syncBaseIntoBranch(p: {
  gitCwd: string;
  baseBranch: string;
  taskId: number;
  sessionId?: number;
  deps?: Partial<BaseSyncDeps>;
}): Promise<BaseSyncResult> {
  // Skip building production defaults when every dep is injected (tests) so
  // the git/verification module graphs never load under bun test.
  const fullyInjected = p.deps?.runGit && p.deps?.resolveConflicts && p.deps?.runVerify;
  const deps: BaseSyncDeps = fullyInjected
    ? (p.deps as BaseSyncDeps)
    : { ...(await defaultDeps()), ...p.deps };

  // NOTE: Stale generated route types made the pre-push typecheck fail
  // (task 1654); Next.js writes them again on start, so drop them first.
  await clearNextBuildCaches(p.gitCwd);

  // 1. Fetch the base. Infra failure (offline, missing remote/branch) must not
  //    block PR creation for every task — fail open.
  try {
    await deps.runGit(['fetch', 'origin', p.baseBranch], p.gitCwd);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn({ taskId: p.taskId, message }, '[base-sync] fetch failed — skipping base sync');
    return { status: 'skipped', changedFiles: 0, conflicts: [], detail: `fetch失敗: ${message}` };
  }

  // 2. Merge origin/<base> into the current (task) branch. skipLog suppresses
  //    the generic runGitCommand ERROR log — merge failures (conflict or
  //    otherwise) are fully handled below with our own warn/info logs, same
  //    rationale as the merge --abort calls further down (task 689).
  let mergeStdout: string;
  try {
    mergeStdout = await deps.runGit(['merge', `origin/${p.baseBranch}`, '--no-edit'], p.gitCwd, {
      skipLog: true,
    });
  } catch {
    // Merge stopped — collect the conflicting files.
    let conflicts: string[] = [];
    try {
      const out = await deps.runGit(['diff', '--name-only', '--diff-filter=U'], p.gitCwd);
      conflicts = out
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      // Conflict listing failed — treated as a non-content merge failure below.
    }

    if (conflicts.length === 0) {
      // Non-zero merge exit WITHOUT content conflicts (dirty tree, unrelated
      // histories, …) is an infra condition, not a resolvable competition —
      // abort best-effort and fail open like the fetch path. skipLog suppresses
      // the generic runGitCommand ERROR log (task 689: expected-failure noise);
      // a failed abort still leaves MERGE_HEAD stuck in the worktree (task 691)
      // and worktree-guard self-heals on the next git operation, so surface the
      // failure through our own warn log instead of the low-level one.
      await deps.runGit(['merge', '--abort'], p.gitCwd, { skipLog: true }).catch((err) => {
        log.warn({ taskId: p.taskId, err }, '[base-sync] merge --abort itself failed');
      });
      log.warn({ taskId: p.taskId }, '[base-sync] merge failed without conflicts — skipping');
      return {
        status: 'skipped',
        changedFiles: 0,
        conflicts: [],
        detail: 'マージが競合以外の理由で失敗したためスキップしました',
      };
    }

    log.info(
      { taskId: p.taskId, conflicts },
      '[base-sync] merge conflicts — attempting in-context resolution',
    );
    let resolvedOk = false;
    let infraUnavailableDetail: string | null = null;
    let strategyResolved = false;
    let strategyStop: string | null = null;
    try {
      // NOTE: Generated files are rebuilt first — the messages JSON alone exceeds
      // the aux prompt limit and withheld every PR whose conflicts included it.
      const { runGit, runNode } = deps;
      const rest = await settleGeneratedConflicts({ gitCwd: p.gitCwd, conflicts, runGit, runNode });
      const { gitCwd, taskId, baseBranch } = p;
      // NOTE: resolved = verified + committed; rolled_back / rollback_failed = stop;
      // not_applicable = untouched, so the aux path below is unchanged.
      const strategy =
        rest.length > 0 && deps.resolveByStrategy
          ? await deps
              .resolveByStrategy({ gitCwd, taskId, sessionId: p.sessionId })
              .catch(() => null)
          : null;
      strategyResolved = strategy?.status === 'resolved';
      strategyStop = strategyStopDetail(strategy, conflicts.length);
      resolvedOk =
        strategyResolved ||
        (!strategyStop &&
          (rest.length === 0 ||
            (await deps.resolveConflicts({ gitCwd, taskId, baseBranch, conflicts: rest }))));
    } catch (err) {
      if (err instanceof Error && err.name === 'ClaudeCliUnavailableError') {
        infraUnavailableDetail = err.message;
      }
      resolvedOk = false;
    }

    if (!resolvedOk) {
      if (strategyStop) {
        return { status: 'conflict_unresolved', changedFiles: 0, conflicts, detail: strategyStop };
      }
      // See the "merge failed without conflicts" branch above for why skipLog
      // is combined with our own warn log on failure.
      await deps.runGit(['merge', '--abort'], p.gitCwd, { skipLog: true }).catch((err) => {
        log.warn({ taskId: p.taskId, err }, '[base-sync] merge --abort itself failed');
      });

      // NOTE: an unavailable resolver is NOT fail-open once conflicts exist (task 1862):
      // pushing the unmerged branch only failed later in the pre-push hook, with no reason.
      let cause = '';
      if (infraUnavailableDetail !== null) {
        cause = `（補助AI CLIが利用できません: ${infraUnavailableDetail}）`;
        log.warn(
          { taskId: p.taskId, conflicts, detail: infraUnavailableDetail },
          '[base-sync] conflict resolver infra unavailable — withholding publication',
        );
      }

      return {
        status: 'conflict_unresolved',
        changedFiles: 0,
        conflicts,
        detail: `origin/${p.baseBranch} とのマージ競合 ${conflicts.length} 件を自動解消できませんでした${cause}`,
      };
    }

    const changedFiles = await countMergeChangedFiles(deps.runGit, p.gitCwd);
    const verifyOk =
      strategyResolved ||
      (await deps.runVerify(p.taskId, p.gitCwd, p.sessionId).catch(() => false));
    if (!verifyOk) {
      return {
        status: 'reverify_failed',
        changedFiles,
        conflicts,
        detail: '競合解消後の lint/型 再検証に失敗しました',
      };
    }
    return {
      status: 'resolved',
      changedFiles,
      conflicts,
      detail: `競合 ${conflicts.length} 件を解消して origin/${p.baseBranch} を取り込みました`,
    };
  }

  // 3. Clean merge. "Already up to date" means no merge commit was made (and
  //    ORIG_HEAD was NOT updated) — nothing changed, no re-verification needed.
  if (/already up to date/i.test(mergeStdout)) {
    return {
      status: 'clean',
      changedFiles: 0,
      conflicts: [],
      detail: `origin/${p.baseBranch} は取り込み済みです`,
    };
  }

  const changedFiles = await countMergeChangedFiles(deps.runGit, p.gitCwd);
  if (changedFiles > 0) {
    // The base brought real file changes on top of this task's work — re-run
    // the lightweight gate so a bad interaction never reaches the PR.
    const verifyOk = await deps.runVerify(p.taskId, p.gitCwd, p.sessionId).catch(() => false);
    if (!verifyOk) {
      return {
        status: 'reverify_failed',
        changedFiles,
        conflicts: [],
        detail: 'base取り込み後の lint/型 再検証に失敗しました',
      };
    }
  }
  return {
    status: 'clean',
    changedFiles,
    conflicts: [],
    detail: `origin/${p.baseBranch} をクリーンに取り込みました（変更 ${changedFiles} ファイル）`,
  };
}
