/**
 * StatusSourceFixture
 *
 * A fixed StatusSource for the status-answer tests: tasks, transitions, cycle
 * events and question.md bodies handed in as data. Test-only.
 */
import type { ImplementerRun } from '../../workflow/code-change-record/bounce-attribution';
import type {
  AwaitingApprovalTask,
  CycleEvent,
  RunningAgent,
  StatusInquiryRecord,
  StatusSource,
  StatusTask,
  StatusTransition,
  ThemeSlots,
} from './status-source';
import type { answerStatus } from './status-answer';

export const NOW = new Date('2026-11-29T03:00:00Z');
export const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

export function task(id: number, patch: Partial<StatusTask> = {}): StatusTask {
  return {
    id,
    title: `タスク${id}`,
    status: 'in-progress',
    workflowStatus: 'in_progress',
    haltReason: null,
    autoRunExcluded: false,
    themeId: 1,
    priority: 'medium',
    updatedAt: ago(10),
    ...patch,
  };
}

/** The running theme every fixture holds unless `themes` replaces it. */
export function theme(patch: Partial<ThemeSlots> = {}): ThemeSlots {
  return {
    themeId: 1,
    themeName: 'rapitas',
    status: 'running',
    processedCount: 0,
    lastError: null,
    currentTaskId: 1600,
    companionTaskIds: [1601],
    ...patch,
  };
}

export interface Fixture {
  /** The active auto-runs; one running theme holding 1600 and 1601 when omitted. */
  themes?: ThemeSlots[];
  tasks?: StatusTask[];
  transitions?: StatusTransition[];
  events?: CycleEvent[] | null;
  questions?: Record<number, string>;
  overlapHeld?: number[];
  prerequisites?: Record<number, Array<{ id: number; title: string; status: string }>>;
  failTasks?: boolean;
  allPrerequisites?: Record<number, Array<{ id: number; title: string; status: string }>>;
  queued?: number[];
  implementerRuns?: ImplementerRun[];
  failImplementerRuns?: boolean;
  awaitingApproval?: AwaitingApprovalTask[];
  failAwaitingApproval?: boolean;
  runningAgents?: Record<number, RunningAgent>;
  /** Receives every recorded status inquiry. */
  inquiries?: StatusInquiryRecord[];
  failRecordInquiry?: boolean;
}

export function source(f: Fixture = {}): StatusSource {
  const tasks = f.tasks ?? [];
  return {
    now: () => NOW,
    listActiveThemes: async () => f.themes ?? [theme()],
    getTasks: async (ids) => {
      if (f.failTasks) throw new Error('db down');
      return tasks.filter((t) => ids.includes(t.id));
    },
    listTasksByWorkflowStatus: async (ws) => tasks.filter((t) => t.workflowStatus === ws),
    listTransitions: async (q) =>
      (f.transitions ?? []).filter(
        (r) =>
          r.createdAt >= q.since &&
          (q.taskId === undefined || r.taskId === q.taskId) &&
          (!q.causes && !q.causePrefixes
            ? true
            : (q.causes ?? []).includes(r.cause ?? '') ||
              (q.causePrefixes ?? []).some((p) => (r.cause ?? '').startsWith(p))),
      ),
    listImplementerRuns: async ({ taskIds, since }) => {
      if (f.failImplementerRuns) throw new Error('db down');
      return (f.implementerRuns ?? []).filter(
        (r) => r.createdAt >= since || taskIds.includes(r.taskId),
      );
    },
    readQuestion: async (id) => f.questions?.[id] ?? null,
    listAwaitingCi: async () => [{ taskId: 1590, title: 'CI待ち', since: ago(5).toISOString() }],
    listAwaitingApproval: async () => {
      if (f.failAwaitingApproval) throw new Error('db down');
      return f.awaitingApproval ?? [];
    },
    openPrerequisites: async (id) => f.prerequisites?.[id] ?? [],
    listPrerequisites: async (id) => f.allPrerequisites?.[id] ?? f.prerequisites?.[id] ?? [],
    hasActiveQueueItem: async (id) => (f.queued ?? []).includes(id),
    readCycleEvents: async () => (f.events === undefined ? [] : f.events),
    isOverlapHeld: async (id) => (f.overlapHeld ?? []).includes(id),
    listOpenTasksSince: async () => [],
    readRunningAgent: async (id) => f.runningAgents?.[id] ?? null,
    readUnreadNotices: async () => ({ total: 0, titles: [] }),
    readDailyReport: async () => null,
    recordStatusInquiry: async (record) => {
      if (f.failRecordInquiry) throw new Error('db down');
      f.inquiries?.push(record);
    },
  };
}

export const text = (a: Awaited<ReturnType<typeof answerStatus>>) =>
  a.sections.flatMap((s) => [...s.lines, ...(s.notes ?? [])]).join('\n');
