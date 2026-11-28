/**
 * ci-wait-overlap-guard
 *
 * Keeps the theme from selecting a task whose plan overlaps the PR of a task
 * waiting for CI (task 1554, example-table row 2). The scope-overlap selection
 * (task 573 B) still falls back to the head when every candidate overlaps some
 * open PR; this guard only removes candidates overlapping a CI-waiting PR from
 * that fallback. Split out of auto-run-selection.ts for the file-size limit.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';

/** The scope-overlap context fields this guard reads or fills. */
export interface CiWaitOverlapContext {
  openPrFiles: string[];
  /** Changed files of open PRs whose task waits for CI (subset of openPrFiles). */
  ciWaitPrFiles?: string[];
  /** A CI-waiting PR's diff could not be read: select nothing until the next tick. */
  ciWaitUnknown?: boolean;
  getPlanFiles: (taskId: number) => Promise<string[]>;
}

/**
 * Whether a candidate's plan overlaps a CI-waiting PR. Empty or missing inputs
 * never block (legacy selection).
 *
 * @param planFiles - Candidate's plan files / 候補の計画のファイル
 * @param ctx - Scope-overlap context / 重なりの文脈
 * @returns true when the candidate must not be picked / 選んではいけないなら true
 */
export function blocksCiWaitOverlap(
  planFiles: string[],
  ctx: Pick<CiWaitOverlapContext, 'ciWaitPrFiles'> | undefined,
): boolean {
  const ci = ctx?.ciWaitPrFiles ?? [];
  if (ci.length === 0 || planFiles.length === 0) return false;
  const norm = (f: string) => f.replace(/\\/g, '/');
  const plan = planFiles.map(norm).filter((f) => f.length > 0 && !f.endsWith('/'));
  return ci.some((prFile) => {
    const pr = norm(prFile);
    return plan.some((p) => p === pr || pr.endsWith(`/${p}`) || p.endsWith(`/${pr}`));
  });
}

/**
 * Whether a candidate must not be picked because of CI-waiting PRs. A plan that could not
 * be read (`null`) counts as overlapping while CI-waiting files exist.
 *
 * @param planFiles - Candidate's plan files, or null when unreadable / 計画ファイル（不明は null）
 * @param ctx - Scope-overlap context / 重なりの文脈
 * @returns true when the candidate must not be picked / 選んではいけないなら true
 */
export function ciWaitBlocksCandidate(
  planFiles: string[] | null,
  ctx: Pick<CiWaitOverlapContext, 'ciWaitPrFiles'> | undefined,
): boolean {
  if (planFiles === null) return (ctx?.ciWaitPrFiles?.length ?? 0) > 0;
  return blocksCiWaitOverlap(planFiles, ctx);
}

/** Lookups for {@link withCiWaitPrFiles} (tests replace them). */
export interface CiWaitPrDeps {
  isAwaitingCi: (prisma: PrismaClient, taskId: number) => Promise<boolean>;
  changedFiles: (prNumber: number, cwd: string) => Promise<string[]>;
  cwd: (prisma: PrismaClient, themeId?: number) => Promise<string | null>;
}

const defaultDeps: CiWaitPrDeps = {
  isAwaitingCi: async (prisma, taskId) => {
    const { isTaskAwaitingCi } = await import('./ci-wait-outcome');
    return isTaskAwaitingCi(prisma, taskId);
  },
  changedFiles: async (prNumber, cwd) => {
    const { getPrChangedFiles } = await import('../open-pr-files-cache');
    return getPrChangedFiles(cwd, prNumber);
  },
  cwd: async (prisma, themeId) => {
    if (themeId == null) return null;
    const theme = await prisma.theme.findUnique({
      where: { id: themeId },
      select: { workingDirectory: true },
    });
    return theme?.workingDirectory ?? null;
  },
};

/**
 * Add the CI-waiting PRs' changed files to a scope-overlap context. Returns the
 * context unchanged on any failure (fail-open, like the rest of the overlap
 * context), and undefined when there is no context.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param ctx - Context built by buildScopeOverlapContext / 重なりの文脈
 * @param prs - Open auto-PRs with their linked task / 開いている自動 PR
 * @param deps - Lookups (tests) / 照会（テスト用）
 * @param themeId - Theme whose working directory gh runs in / テーマID
 * @returns The context with ciWaitPrFiles / CI 待ちのファイルを足した文脈
 */
export async function withCiWaitPrFiles<T extends CiWaitOverlapContext>(
  prisma: PrismaClient,
  ctx: T | undefined,
  prs: Array<{ prNumber: number; linkedTaskId?: number | null }>,
  deps: CiWaitPrDeps = defaultDeps,
  themeId?: number,
): Promise<T | undefined> {
  if (!ctx) return ctx;
  // NOTE: an unreadable diff must never read as "no files" — it blocks selection this tick.
  const unknown = { ...ctx, ciWaitUnknown: true };
  try {
    const waiting: number[] = [];
    for (const pr of prs) {
      if (pr.linkedTaskId != null && (await deps.isAwaitingCi(prisma, pr.linkedTaskId))) {
        waiting.push(pr.prNumber);
      }
    }
    if (waiting.length === 0) return ctx;
    const cwd = await deps.cwd(prisma, themeId);
    if (!cwd) return unknown;
    const files = (await Promise.all(waiting.map((n) => deps.changedFiles(n, cwd)))).flat();
    return files.length > 0 ? { ...ctx, ciWaitPrFiles: [...new Set(files)] } : unknown;
  } catch {
    return unknown;
  }
}
