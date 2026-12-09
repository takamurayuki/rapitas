import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { selectNextTask } from '../../auto-run-selection';
import type { ParallelFilter } from '../parallel-types';
/**
 * fake-park-db.test-support
 *
 * In-memory slice of the DB the task-1600 park tests touch: Theme (themes 1 and
 * 49 share one repository), ThemeAutoRun (fakeThemeAutoRun), WorkflowQueueItem
 * (findMany / findFirst / updateMany / count with the filters parked-item and
 * repository-peers use), GitHubPullRequest and WorkflowTransition. Test-only.
 */
import { fakeThemeAutoRun, runningRow, type FakeRow } from './fake-theme-auto-run.test-support';

/** One queue item row. */
export interface FakeQueueItem {
  id: number;
  taskId: number;
  themeId: number | null;
  status: string;
  result: string | null;
  priority?: number;
  currentPhase?: string;
}

type Cond = Record<string, unknown>;

function hit(value: unknown, cond: unknown): boolean {
  if (cond && typeof cond === 'object') {
    const c = cond as {
      in?: unknown[];
      notIn?: unknown[];
      not?: unknown;
      startsWith?: string;
      gt?: number;
    };
    if (c.in && !c.in.includes(value)) return false;
    if (c.notIn && c.notIn.includes(value)) return false;
    if ('not' in c && value === c.not) return false;
    if (
      c.startsWith !== undefined &&
      !(typeof value === 'string' && value.startsWith(c.startsWith))
    ) {
      return false;
    }
    if (c.gt !== undefined && !(typeof value === 'number' && value > c.gt)) return false;
    return true;
  }
  return value === cond;
}

function matches(row: object, where: Cond = {}): boolean {
  for (const [k, cond] of Object.entries(where)) {
    if (k === 'OR') {
      if (!(cond as Cond[]).some((c) => matches(row, c))) return false;
      continue;
    }
    if (!hit((row as Record<string, unknown>)[k], cond)) return false;
  }
  return true;
}

/**
 * Build the fake client.
 *
 * @param opts - Rows and failure switches / 行と失敗の指定
 * @returns The fake prisma plus its tables / 偽クライアントと表
 */
export function fakeParkDb(opts: {
  runs?: FakeRow[];
  items: FakeQueueItem[];
  openPrs?: number[];
  slotReadFails?: boolean;
  /** Stored WorkflowTransition rows findMany answers from (task 1857). */
  history?: Array<Record<string, unknown>>;
}) {
  const runs = opts.runs ?? [runningRow({ themeId: 1, companionTasksJson: '[]' })];
  const tar = fakeThemeAutoRun(runs);
  const transitions: Array<Record<string, unknown>> = [];
  const themes = [
    { id: 1, workingDirectory: 'C:/Projects/rapitas' },
    { id: 49, workingDirectory: 'c:/projects/rapitas' },
  ];
  const prisma = {
    theme: {
      findUnique: async (a: { where: { id: number } }) =>
        themes.find((t) => t.id === a.where.id) ?? null,
      findMany: async () => themes,
    },
    themeAutoRun: {
      ...tar.model,
      findFirst: async (a: { where: Cond }) => {
        if (opts.slotReadFails) throw new Error('db down');
        return tar.model.findFirst(a as never);
      },
    },
    workflowQueueItem: {
      findMany: async (a: { where?: Cond } = {}) => opts.items.filter((i) => matches(i, a.where)),
      findFirst: async (a: { where?: Cond } = {}) =>
        opts.items.find((i) => matches(i, a.where)) ?? null,
      count: async (a: { where?: Cond } = {}) =>
        opts.items.filter((i) => matches(i, a.where)).length,
      updateMany: async (a: { where: Cond; data: Partial<FakeQueueItem> }) => {
        const rows = opts.items.filter((i) => matches(i, a.where));
        for (const r of rows) Object.assign(r, a.data);
        return { count: rows.length };
      },
    },
    // Every open PR is linked to a task of the repository in this fake.
    gitHubPullRequest: {
      findMany: async (a: { where: { state?: string } }) =>
        a.where.state === 'open' ? (opts.openPrs ?? []).map((prNumber) => ({ prNumber })) : [],
    },
    task: { findMany: async () => [{ id: 1 }] },
    workflowTransition: {
      create: async (a: { data: Record<string, unknown> }) => {
        transitions.push(a.data);
        return a.data;
      },
      findMany: async (a: { where?: Cond } = {}) =>
        (opts.history ?? []).filter((t) => matches(t, a.where)),
      findFirst: async () => null,
    },
  };
  const transactionalPrisma = {
    ...prisma,
    async $transaction<T>(fn: (tx: typeof prisma) => Promise<T>): Promise<T> {
      const before = structuredClone({ runs, items: opts.items, transitions });
      try {
        return await fn(prisma);
      } catch (error) {
        runs.splice(0, runs.length, ...before.runs);
        opts.items.splice(0, opts.items.length, ...before.items);
        transitions.splice(0, transitions.length, ...before.transitions);
        throw error;
      }
    },
  };
  return {
    prisma: transactionalPrisma,
    runs,
    items: opts.items,
    transitions,
    autoRunWrites: tar.writes,
  };
}

interface Candidate {
  id: number;
  priority: string;
  status?: string;
  /** Task.labels as stored (JSON string array). */
  labels?: string;
  /** Default 'plan_approved'; null is a task that never started. */
  workflowStatus?: string | null;
  /** Default 'standard'. */
  workflowMode?: string;
}

/** Only the selected columns, so a column missing from a production select stays missing. */
function pickColumns(row: Record<string, unknown>, select?: Cond): Record<string, unknown> {
  if (!select) return row;
  return Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]));
}

export function setupParkedSelection(opts: {
  candidates: Candidate[];
  items: FakeQueueItem[];
  head?: number | null;
  companions?: number[];
  openPrs?: number[];
  peerRuns?: Parameters<typeof runningRow>[0][];
  history?: Array<Record<string, unknown>>;
}) {
  const db = fakeParkDb({
    runs: [
      runningRow({
        themeId: 1,
        currentTaskId: opts.head ?? null,
        companionTasksJson: JSON.stringify(
          (opts.companions ?? []).map((taskId) => ({ taskId, since: 1 })),
        ),
      }),
      ...(opts.peerRuns ?? []).map((r) => runningRow(r)),
    ],
    items: opts.items,
    openPrs: opts.openPrs,
    history: opts.history,
  });
  const rows = opts.candidates.map((c, i) => ({
    id: c.id,
    title: `task ${c.id}`,
    status: c.status ?? 'in-progress',
    workflowStatus: c.workflowStatus === undefined ? 'plan_approved' : c.workflowStatus,
    workflowMode: c.workflowMode ?? 'standard',
    priority: c.priority,
    createdAt: new Date(1_000 + i),
    complexityScore: null,
    labels: c.labels ?? '[]',
    autoRunExcluded: false,
    parentId: null,
    haltReason: null,
    githubPrId: null,
  }));
  const taskWrites: unknown[] = [];
  const prisma = {
    ...db.prisma,
    userSettings: {
      findFirst: async () => ({ autoRunMaxConcurrency: 3, workflowDisabledGlobally: false }),
    },
    task: {
      findMany: async (a: { where?: Cond; select?: Cond } = {}) => {
        // The decision check's fallback-PR read: no candidate has a PR number.
        if (a.where && 'githubPrId' in a.where) return [];
        const noQuestions = JSON.stringify(a.where ?? {}).includes('"not":"awaiting_question"');
        return rows
          .filter((r) => !noQuestions || r.workflowStatus !== 'awaiting_question')
          .map((r) => pickColumns(r, a.select));
      },
      // Lets a `decision` park be judged released (isTaskDecisionPending).
      findUnique: async (a: { where: { id: number } }) =>
        rows.find((r) => r.id === a.where.id) ?? null,
      count: async () => 0,
      update: async (a: unknown) => taskWrites.push(a),
      updateMany: async (a: unknown) => taskWrites.push(a),
    },
  };
  const select = (filter?: ParallelFilter) =>
    filter
      ? selectNextTask(
          prisma as unknown as PrismaClient,
          1,
          'priority',
          [],
          0,
          null,
          undefined,
          filter,
        )
      : selectNextTask(prisma as unknown as PrismaClient, 1, 'priority', [], 0);
  return { db, prisma, select, taskWrites };
}

/** ????????????????????????????????? */
export function recheckClientForSelection({
  db,
  prisma,
}: Pick<ReturnType<typeof setupParkedSelection>, 'db' | 'prisma'>) {
  return {
    ...prisma,
    task: {
      ...prisma.task,
      findUnique: async () => ({
        themeId: 1,
        workflowStatus: 'plan_approved',
        workflowMode: 'standard',
        description: '',
      }),
    },
    taskDependency: { findFirst: async () => null },
    workflowTransition: {
      ...prisma.workflowTransition,
      findMany: async (args: { where: { taskId: number } }) =>
        db.transitions
          .filter((t) => t.taskId === args.where.taskId)
          .map((t) => ({ ...t, createdAt: new Date() })),
    },
  };
}
