/**
 * parallel-filter
 *
 * Builds the parallel-safety filter selectNextTask applies (task 1552): reads
 * each side's plan and description, the dependency table and the import
 * relation, then asks judgePair. Also records refused candidates. Split out of
 * companion-selection.ts for the file-size limit. Also records the facts it
 * read for the selection reuse (task 1673). Not responsible for choosing.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { logCycleEvent } from '../../../observability';
import {
  judgePair,
  collectPlanFiles,
  isEmptyPlanFileSet,
  type PairSide,
} from './parallel-safety-rules';
import { dependencyRefsOf } from './dependency-refs';
import { dropRefsWaitingOnSelf } from './dependency-refs-table';
import { isPlanlessCandidate } from './recheck/recheck-state';
import { isResearchStage } from './recheck/recheck-planning-active';
import { createBroadDirectoryCheck } from './shared-directories';
import { findImportRelation } from './import-relation';
import type { ParallelFilter, ParallelRejection } from './parallel-types';
import { readFile } from 'node:fs/promises';
import { timeStage, timeStageSync } from '../tick/tick-stage-timer';
import {
  emptyFilterFacts,
  type FilterReuseContext,
} from '../selection-reuse/selection-reuse-types';

/** A parallel filter that may carry the context its result can be reused on (task 1673). */
export type ReusableFilter = ParallelFilter & { reuseContext?: FilterReuseContext };

/** A running task to compare candidates against. */
export interface Opponent {
  taskId: number;
  /** Same theme → a missing plan refuses; another theme → file rules pass. */
  sameTheme: boolean;
}

/** Collaborators, injectable for tests. */
export interface ParallelFilterDeps {
  readPlan: (taskId: number) => Promise<string | null>;
  importRelated: (cwd: string, a: string[], b: string[]) => Promise<boolean>;
  /**
   * Called once for each candidate the filter lets through, with the planless
   * verdict it judged on (task 1572). Selection writes the re-check mark from
   * this verdict instead of re-reading, so a plan saved in between cannot
   * drop the mark. Omitted by every other caller.
   */
  onAdmit?: (taskId: number, admission: PlanlessAdmission) => void;
}

/** The planless verdict a candidate was admitted on. */
export interface PlanlessAdmission {
  planless: boolean;
  workflowStatus: string | null;
  /** Researching tasks without a plan the planned candidate was admitted next to. / 後で照合する相手 */
  planningOpponentIds?: number[];
}

const defaultFilterDeps: ParallelFilterDeps = {
  readPlan: async (taskId) => {
    const { readWorkflowFile } = await import('../../workflow-file-utils');
    return readWorkflowFile(taskId, 'plan').catch(() => null);
  },
  importRelated: async (cwd, a, b) => (await findImportRelation(cwd, a, b)) != null,
};

type DependencyModel = {
  findFirst: (args: unknown) => Promise<unknown>;
};

/**
 * Build the parallel-safety filter for a set of opponents.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param opponents - Running tasks to compare with / 比較相手
 * @param cwd - Repository working directory (import check) / 作業ディレクトリ
 * @param deps - Test overrides / テスト用差し替え
 * @returns Filter for selectNextTask / 選定用フィルタ
 */
export function buildParallelFilter(
  prisma: PrismaClient,
  opponents: Opponent[],
  cwd: string | null,
  deps: Partial<ParallelFilterDeps> = {},
): ReusableFilter {
  const d: ParallelFilterDeps = { ...defaultFilterDeps, ...deps };
  // Task 1673: what this run read, so a saved "nothing selectable" result can
  // be re-validated without judging again (selection-reuse/).
  const facts = emptyFilterFacts();
  const degrade = <T>(fallback: T) => {
    facts.degraded = true;
    return fallback;
  };
  const broadCheck = cwd ? createBroadDirectoryCheck(cwd) : undefined;
  const isBroadDirectory = broadCheck
    ? (dir: string) => {
        const broad = broadCheck(dir);
        facts.broadDirectories.set(dir, broad);
        return broad;
      }
    : undefined;
  const sides = new Map<number, Promise<PairSide>>();
  const side = (taskId: number) => {
    if (!sides.has(taskId)) {
      sides.set(
        taskId,
        timeStage('plan_read', async () => {
          const [plan, task] = await Promise.all([
            d.readPlan(taskId).catch(() => degrade(null)),
            prisma.task
              .findUnique({
                where: { id: taskId },
                select: { description: true, workflowStatus: true, workflowMode: true },
              })
              .catch(() => degrade(null)),
          ]);
          if (plan == null) facts.planNullTaskIds.add(taskId);
          return {
            taskId,
            plan,
            description: task?.description ?? null,
            // Kept undefined when unread: null means "not started", which judgePair lets pass.
            workflowStatus: task?.workflowStatus,
            workflowMode: task?.workflowMode ?? null,
          };
        }),
      );
    }
    return sides.get(taskId)!;
  };

  const filter: ReusableFilter = async (candidate) => {
    const cand = await side(candidate.id);
    const refs = await dropRefsWaitingOnSelf(prisma, cand.taskId, dependencyRefsOf(cand));
    const incomplete = new Set<number>();
    if (refs.length > 0) {
      const rows = await prisma.task
        .findMany({ where: { id: { in: refs } }, select: { id: true, status: true } })
        .catch(() => degrade([] as Array<{ id: number; status: string }>));
      for (const id of refs) facts.dependencyStatuses.set(id, null);
      // Same meaning of "done" as UNMET_DEPENDENCIES_EXCLUDED.
      for (const r of rows) {
        facts.dependencyStatuses.set(r.id, r.status);
        if (r.status !== 'done') incomplete.add(r.id);
      }
    }
    // Task 1572: a candidate that has not planned yet (and changes no files
    // before its implementer) is compared on dependencies only; the
    // implementer re-check compares its files once the plan exists.
    const hasFiles = !isEmptyPlanFileSet(collectPlanFiles(cand.plan));
    const planless = isPlanlessCandidate(cand.workflowStatus, hasFiles);
    const planningOpponentIds: number[] = [];
    for (const o of opponents) {
      if (o.taskId === candidate.id) continue;
      const act = await side(o.taskId);
      const depModel = (prisma as unknown as { taskDependency?: DependencyModel }).taskDependency;
      const link = depModel
        ? await depModel
            .findFirst({
              where: {
                OR: [
                  { taskId: candidate.id, dependsOnTaskId: o.taskId },
                  { taskId: o.taskId, dependsOnTaskId: candidate.id },
                ],
              },
              select: { id: true },
            })
            .catch(() => degrade(null))
        : null;
      const ctx = {
        requirePlans: o.sameTheme && !planless,
        tableLinked: link != null,
        incompleteTaskIds: incomplete,
        isBroadDirectory,
      };
      const verdict = timeStageSync('overlap_judge', () => judgePair(cand, act, ctx));
      if (!verdict.ok) return { ...verdict, detail: `vs task ${o.taskId}: ${verdict.detail}` };
      if (
        hasFiles &&
        isEmptyPlanFileSet(collectPlanFiles(act.plan)) &&
        isResearchStage(act.workflowStatus, act.workflowMode)
      ) {
        planningOpponentIds.push(o.taskId);
      }
      const a = collectPlanFiles(cand.plan).files;
      const b = collectPlanFiles(act.plan).files;
      if (cwd && a.length > 0 && b.length > 0) {
        const related = await timeStage('overlap_judge', () =>
          d.importRelated(cwd, a, b).catch(() => degrade(false)),
        );
        facts.imports.push({ cwd, a, b, related });
        if (related) {
          return {
            ok: false,
            reason: 'import_relation',
            detail: `vs task ${o.taskId}: planned files import each other`,
          };
        }
      }
    }
    d.onAdmit?.(candidate.id, {
      planless,
      workflowStatus: cand.workflowStatus ?? null,
      ...(planningOpponentIds.length > 0 ? { planningOpponentIds } : {}),
    });
    return { ok: true };
  };
  // An injected plan reader (tests) reads plans the fingerprint cannot see,
  // so such a filter is never reused.
  if (deps.readPlan) return filter;
  filter.reuseContext = {
    opponents: opponents.map((o) => ({ taskId: o.taskId, sameTheme: o.sameTheme })),
    cwd,
    facts,
    // An injected import check (tests) is also the re-check; the default one
    // re-reads the files without the 60 s source cache.
    recheckImport: deps.importRelated ?? recheckImportUncached,
    recheckBroad: createBroadDirectoryCheck,
  };
  return filter;
}

async function recheckImportUncached(cwd: string, a: string[], b: string[]): Promise<boolean> {
  const read = (absPath: string) => readFile(absPath, 'utf8').catch(() => null);
  return (await findImportRelation(cwd, a, b, read)) != null;
}

/**
 * Record each refused candidate (task.deferred, cause `parallel_rejected`).
 *
 * @param themeId - Theme / テーマID
 * @param rejected - Refusals / 不可だった候補
 * @param role - Which selection refused them / 選定の種類
 */
export function logParallelRejections(
  themeId: number,
  rejected: ParallelRejection[] | undefined,
  role: 'head' | 'companion',
): void {
  for (const r of rejected ?? []) {
    // NOTE: recorded as task.deferred + cause 'parallel_rejected' instead of a
    // new event name — the CycleEventName union lives outside this task's plan.
    logCycleEvent('task.deferred', {
      theme: themeId,
      task: r.taskId,
      cause: 'parallel_rejected',
      reason: r.reason,
      role,
      detail: r.detail.slice(0, 300),
      msg: 'candidate not run in parallel — it would collide with a running task',
    });
  }
}
