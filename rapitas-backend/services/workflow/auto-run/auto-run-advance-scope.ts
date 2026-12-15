/**
 * auto-run-advance-scope
 *
 * Builds the scope-overlap selection context (task 573 B): the union of
 * changed files across a theme's open auto-PRs (gh, TTL-cached) plus a
 * plan-file loader. Split out of auto-run-advance-select.ts (task 784) to
 * stay under the file-size ratchet. Not responsible for task selection
 * itself — see auto-run-selection.ts.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import * as prCache from './open-pr-files-cache';
import type { ScopeOverlapContext } from './auto-run-selection-types';
import { readTaskAwaitingCi } from '../awaiting-ci-lookup';
import { overlappingFiles } from './auto-run-scope-overlap';
import type { ParallelFilter } from './parallel/parallel-types';

type ScopePr = { prNumber: number; linkedTaskId?: number | null };

export interface CiWaitScope extends ScopeOverlapContext {
  ciWaitPrFiles: string[];
  confirmedCiWaitPrs: ReadonlySet<number>;
  ciWaitUnknown: boolean;
  getCiWaitPlanFiles: (taskId: number) => Promise<string[]>;
}

/**
 * Build the scope-overlap selection context (task 573 B): the union of
 * changed files across the theme's open auto-PRs (gh, TTL-cached) plus a
 * plan-file loader. A confirmed CI wait keeps the context strict even when
 * its PR is missing. A failed CI-wait lookup propagates to the selection gate.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme being advanced / 対象テーマ
 * @param openAutoPrs - The theme's open auto-created PRs / オープン自動PR一覧
 */
export async function buildScopeOverlapContext(
  prisma: PrismaClient,
  themeId: number,
  openAutoPrs: ScopePr[],
): Promise<CiWaitScope | undefined> {
  const waitingIds = await readWaitingTasks(prisma, themeId);
  if (openAutoPrs.length === 0 && waitingIds.size === 0) return undefined;
  const theme = await prisma.theme
    .findUnique({ where: { id: themeId }, select: { workingDirectory: true } })
    .catch(() => null);
  const cwd = theme?.workingDirectory;
  const matchedIds = new Set<number>();
  const confirmedCiWaitPrs = new Set<number>();
  const ciFiles = new Set<string>();
  let ciWaitUnknown = false;
  const fileSets = await Promise.all(
    openAutoPrs.map(async (pr) => {
      if (pr.linkedTaskId == null || !waitingIds.has(pr.linkedTaskId)) {
        return cwd ? prCache.getPrChangedFiles(cwd, pr.prNumber).catch(() => []) : [];
      }
      matchedIds.add(pr.linkedTaskId);
      const files = cwd
        ? await prCache.getCurrentCiWaitPrFiles(cwd, pr.prNumber).catch(() => null)
        : null;
      if (files === null) {
        ciWaitUnknown = true;
        return [];
      }
      confirmedCiWaitPrs.add(pr.prNumber);
      for (const file of files) ciFiles.add(file);
      return files;
    }),
  );
  ciWaitUnknown ||= matchedIds.size !== waitingIds.size;
  const openPrFiles = [...new Set(fileSets.flat())];
  if (openPrFiles.length === 0 && waitingIds.size === 0) return undefined;

  return {
    openPrFiles,
    openPrs: openAutoPrs.map((pr, i) => ({ taskId: pr.linkedTaskId ?? null, files: fileSets[i] })),
    strict: waitingIds.size > 0,
    ciWaitPrFiles: [...ciFiles],
    confirmedCiWaitPrs,
    ciWaitUnknown,
    getCiWaitPlanFiles: async (taskId) => {
      const { overlapPlanFiles } = await import('../overlap-plan-files');
      const row = await prisma.workflowFile.findUnique({
        where: { taskId_fileType: { taskId, fileType: 'plan' } },
        select: { content: true },
      });
      if (row) return overlapPlanFiles(row.content);
      const { readWorkflowFile } = await import('../workflow-file-utils');
      const plan = await readWorkflowFile(taskId, 'plan');
      return plan ? overlapPlanFiles(plan) : [];
    },
    getPlanFiles: async (taskId: number) => {
      // Lazy import keeps the workflow-file module graph out of this
      // scheduler's static test surface.
      const { readWorkflowFile } = await import('../workflow-file-utils');
      const { overlapPlanFiles } = await import('../overlap-plan-files');
      const plan = await readWorkflowFile(taskId, 'plan').catch(() => null);
      if (!plan) return []; // no plan (lightweight) → never deferred
      return overlapPlanFiles(plan);
    },
  };
}

async function readWaitingTasks(prisma: PrismaClient, themeId: number): Promise<Set<number>> {
  const tasks = await prisma.task.findMany({
    where: { themeId, status: 'in-progress', workflowStatus: 'verify_done', haltReason: null },
    select: { id: true },
  });
  const ids = new Set<number>();
  for (const task of tasks) {
    if (await readTaskAwaitingCi(task.id, prisma)) ids.add(task.id);
  }
  return ids;
}

/** CI 待ちの重複は実行中候補や通常 PR のフォールバックでも除外する。 */
export function filterCiWaitOverlap(
  scope: CiWaitScope | undefined,
  next?: ParallelFilter,
): ParallelFilter | undefined {
  if (!scope?.ciWaitPrFiles?.length) return next;
  return async (candidate) => {
    const files = await scope.getCiWaitPlanFiles(candidate.id);
    const overlap = overlappingFiles(files, scope.ciWaitPrFiles);
    if (overlap.length > 0) {
      // NOTE: File names are kept so deferrals can be counted per file; the leading sentence is unchanged.
      return {
        ok: false,
        reason: 'file_overlap',
        detail: `CI 待ち PR と重複: ${overlap.slice(0, 20).join(', ')}`,
      };
    }
    return next ? next(candidate) : { ok: true };
  };
}
