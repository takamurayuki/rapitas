/**
 * StatusPrismaSource
 *
 * The real {@link StatusSource}: the database, the cycle log and the overlap
 * guard's memory. Reads only, except that a status inquiry adds its own
 * `AssistantAction` row (`recordStatusInquiry`).
 *
 * The scheduler-side helpers (CI and approval lookups, overlap guard) are imported lazily,
 * so loading ラピ's routes does not pull the whole auto-run graph in with them.
 */
import { prisma } from '../../../config/database';
import { parseCompanions } from '../../workflow/auto-run/parallel/companion-json';
import { listPrerequisites, openPrerequisites } from '../../task/task-dependencies';
import { loadImplementerRuns } from '../../workflow/code-change-record/bounce-attribution';
import { cycleLogPathsSince, readCycleEventsFrom } from './cycle-log-reader';
import { loadRunningAgent, saveStatusInquiry } from './status-inquiry';
import type {
  SimilarCandidate,
  StatusSource,
  StatusTask,
  StatusTransition,
  ThemeSlots,
  TransitionQuery,
} from './status-source';
import { MAX_TRANSITIONS, MAX_WAITING_TASKS } from './status-source';
import { DAY_MS } from './status-sections';

const TASK_SELECT = {
  id: true,
  title: true,
  status: true,
  workflowStatus: true,
  haltReason: true,
  autoRunExcluded: true,
  themeId: true,
  priority: true,
  updatedAt: true,
} as const;

/** Most candidates the similarity search weighs. */
const MAX_SIMILAR_CANDIDATES = 500;

/**
 * Build the Prisma `where` for a transition query.
 *
 * @param q - What to read / 読む条件
 * @returns The where clause / 検索条件
 */
export function transitionWhere(q: TransitionQuery): Record<string, unknown> {
  const causeOr = [
    ...(q.causes && q.causes.length > 0 ? [{ cause: { in: [...q.causes] } }] : []),
    ...(q.causePrefixes ?? []).map((p) => ({ cause: { startsWith: p } })),
  ];
  return {
    createdAt: { gte: q.since },
    ...(q.taskId !== undefined ? { taskId: q.taskId } : {}),
    ...(causeOr.length > 0 ? { OR: causeOr } : {}),
  };
}

/**
 * The status source backed by the running system.
 *
 * @returns A source that reads the database and the cycle log / 実データを読むソース
 */
export function createPrismaStatusSource(): StatusSource {
  return {
    now: () => new Date(),

    async listActiveThemes(): Promise<ThemeSlots[]> {
      const rows = await prisma.themeAutoRun.findMany({
        // An idle theme holds no slot; a currentTaskId it kept is a leftover.
        where: { status: { not: 'idle' } },
        select: {
          themeId: true,
          status: true,
          processedCount: true,
          lastError: true,
          currentTaskId: true,
          companionTasksJson: true,
        },
        orderBy: { themeId: 'asc' },
      });
      if (rows.length === 0) return [];
      const themes = await prisma.theme.findMany({
        where: { id: { in: rows.map((r) => r.themeId) } },
        select: { id: true, name: true },
      });
      return rows.map((r) => ({
        themeId: r.themeId,
        themeName: themes.find((t) => t.id === r.themeId)?.name ?? `#${r.themeId}`,
        status: r.status,
        processedCount: r.processedCount,
        lastError: r.lastError,
        currentTaskId: r.currentTaskId,
        companionTaskIds: parseCompanions(r.companionTasksJson).map((c) => c.taskId),
      }));
    },

    async getTasks(ids: number[]): Promise<StatusTask[]> {
      if (ids.length === 0) return [];
      return (await prisma.task.findMany({
        where: { id: { in: [...new Set(ids)] } },
        select: TASK_SELECT,
      })) as StatusTask[];
    },

    async listTasksByWorkflowStatus(
      workflowStatus: string,
      options?: { all?: boolean },
    ): Promise<StatusTask[]> {
      return (await prisma.task.findMany({
        where: { workflowStatus, status: { notIn: ['done', 'cancelled'] } },
        select: TASK_SELECT,
        orderBy: { updatedAt: 'asc' },
        // One more than is shown, so a capped caller can say there were more.
        // `all` (the status answer, plan R4) sets no take at all: a larger
        // number would only move where the list is cut.
        ...(options?.all ? {} : { take: MAX_WAITING_TASKS + 1 }),
      })) as StatusTask[];
    },

    async listTransitions(q: TransitionQuery): Promise<StatusTransition[]> {
      // NOTE: newest first, then reversed: a capped read must drop the OLDEST
      // rows, not today's (verify R4 — ascending order kept 2000 old rows).
      const rows = await prisma.workflowTransition.findMany({
        where: transitionWhere(q),
        select: {
          taskId: true,
          cause: true,
          fromStatus: true,
          toStatus: true,
          metadata: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: MAX_TRANSITIONS,
      });
      return rows.reverse();
    },

    listImplementerRuns: (query: { taskIds: number[]; since: Date }) =>
      loadImplementerRuns(prisma, query),

    async readQuestion(taskId: number): Promise<string | null> {
      const row = await prisma.workflowFile.findFirst({
        where: { taskId, fileType: 'question' },
        select: { content: true },
      });
      return row?.content ?? null;
    },

    async listAwaitingCi(themeId: number) {
      const { listAwaitingCi } = await import('../../workflow/awaiting-ci-lookup');
      // NOTE: listAwaitingCi answers [] on its own errors, so "none" and "could
      // not read" are indistinguishable here (a known limit, see verify).
      return (await listAwaitingCi(themeId)).map((e) => ({
        taskId: e.taskId,
        title: e.title,
        since: e.since,
      }));
    },

    async listAwaitingApproval() {
      const { readAwaitingApproval } = await import('../../workflow/awaiting-approval-lookup');
      return readAwaitingApproval();
    },

    openPrerequisites: (taskId: number) => openPrerequisites(taskId),

    listPrerequisites: (taskId: number) => listPrerequisites(taskId),

    async hasActiveQueueItem(taskId: number): Promise<boolean> {
      const n = await prisma.workflowQueueItem.count({
        where: { taskId, status: { in: ['queued', 'running', 'waiting_approval'] } },
      });
      return n > 0;
    },

    readCycleEvents: (since: Date, evts: readonly string[]) =>
      readCycleEventsFrom(cycleLogPathsSince(since, new Date()), since, evts),

    async isOverlapHeld(taskId: number): Promise<boolean> {
      const { isOverlapHeld } = await import('../../workflow/workflow-orchestrator-overlap-guard');
      return isOverlapHeld(taskId);
    },

    async listOpenTasksSince(since: Date): Promise<SimilarCandidate[]> {
      return prisma.task.findMany({
        where: {
          updatedAt: { gte: since },
          status: { notIn: ['done', 'cancelled'] },
          parentId: null,
        },
        select: { id: true, title: true, description: true, status: true, workflowStatus: true },
        orderBy: { updatedAt: 'desc' },
        take: MAX_SIMILAR_CANDIDATES,
      });
    },

    async readUnreadNotices(limit: number) {
      const where = { isRead: false, type: { not: 'daily_report' } };
      const [total, rows] = await Promise.all([
        prisma.notification.count({ where }),
        prisma.notification.findMany({
          where,
          select: { title: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit,
        }),
      ]);
      return { total, titles: rows.map((r) => r.title) };
    },

    async readDailyReport(dayStart: Date): Promise<string | null> {
      // Read or not: opening the report must not remove it from today's answer.
      const row = await prisma.notification.findFirst({
        where: {
          type: 'daily_report',
          createdAt: { gte: dayStart, lt: new Date(dayStart.getTime() + DAY_MS) },
        },
        select: { message: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      return row?.message ?? null;
    },

    readRunningAgent: (taskId: number) => loadRunningAgent(prisma, taskId),

    recordStatusInquiry: (record) => saveStatusInquiry(prisma, record),
  };
}
