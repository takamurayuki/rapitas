/**
 * ci-repair-round / auto-merge-ci-repair-settle fake DB
 *
 * Shared mutable state and the in-memory Prisma stand-in of the settle watcher
 * tests. Module mocks live in auto-merge-ci-repair-settle.test-support.
 */
import type { PrCheck } from '../auto-merge-checks';

interface Row {
  id: number;
  taskId: number;
  cause: string;
  fromStatus?: string | null;
  toStatus: string;
  createdAt: Date;
  metadata: string | null;
}
interface QItem {
  id: number;
  taskId: number;
  status: string;
  currentPhase: string;
  priority: number;
  result: string | null;
}
type TaskRow = Record<string, unknown> & { status: string; workflowStatus: string };

export const TASK = 1747;
export const PR = 1896;
export const A = 'a'.repeat(40); // PR head as GitHub reports it (auto-merge-checks mock)
export const V = 'b'.repeat(40); // verified commit

/** Mutable state shared with the tests (imported bindings cannot be reassigned). */
export const h = {
  task: {} as TaskRow,
  rows: [] as Row[],
  items: [] as QItem[],
  logs: [] as Array<{ taskId: number; action: string; metadata: string; createdAt: Date }>,
  runningAgents: 0,
  beforeTx: null as (() => void) | null,
  relation: 'merge_only' as 'same' | 'merge_only' | 'task_changes',
  prHeads: [] as string[],
  /** Check rows returned by both the settle probe and the watcher's read. */
  checks: [] as PrCheck[],
  /** Required check names of the fake quality gates. */
  required: [] as string[],
};

let clock = 0;
const at = () => new Date(1_800_000_000_000 + ++clock * 1000);

/** Restart the record clock. */
export const resetClock = (): void => void (clock = 0);

/** Append a transition row, one second after the previous record. */
export const add = (cause: string, toStatus = 'in_progress', metadata: object = {}) =>
  h.rows.push({
    id: h.rows.length + 1,
    taskId: TASK,
    cause,
    toStatus,
    createdAt: at(),
    metadata: JSON.stringify(metadata),
  });

const pickCols = (r: Row, sel: object) =>
  Object.fromEntries(Object.keys(sel).map((k) => [k, r[k as keyof Row]]));
type DateWhere = { gte?: Date; gt?: Date; lt?: Date };
type Where = { taskId?: number; cause?: string | { in: string[] }; createdAt?: DateWhere };
const inDate = (d: Date, w?: DateWhere) =>
  !w || ((!w.gte || d >= w.gte) && (!w.gt || d > w.gt) && (!w.lt || d < w.lt));
function matching(where: Where): Row[] {
  return h.rows
    .filter((r) => where.taskId == null || r.taskId === where.taskId)
    .filter((r) =>
      where.cause == null
        ? true
        : typeof where.cause === 'string'
          ? r.cause === where.cause
          : where.cause.in.includes(r.cause),
    )
    .filter((r) => inDate(r.createdAt, where.createdAt))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

function taskMatches(where: Record<string, unknown>): boolean {
  if (where.id != null && where.id !== TASK) return false;
  for (const f of [
    'status',
    'workflowStatus',
    'autoRunExcluded',
    'haltReason',
    'workflowDisabled',
  ]) {
    if (!(f in where)) continue;
    const w = where[f];
    if (w && typeof w === 'object' && 'in' in w) {
      if (!(w as { in: unknown[] }).in.includes(h.task[f])) return false;
    } else if (h.task[f] !== w) return false;
  }
  return true;
}

type QWhere = {
  id?: number;
  taskId?: number;
  status?: string | { in: string[] };
  currentPhase?: { not: string };
};
const qMatch = (w: QWhere) =>
  h.items.filter(
    (i) =>
      (w.id == null || i.id === w.id) &&
      (w.taskId == null || i.taskId === w.taskId) &&
      (w.status == null ||
        (typeof w.status === 'string' ? i.status === w.status : w.status.in.includes(i.status))) &&
      (!w.currentPhase || i.currentPhase !== w.currentPhase.not),
  );

export const db = {
  gitHubPullRequest: {
    findMany: async () => [
      {
        prNumber: PR,
        baseBranch: 'develop',
        linkedTaskId: TASK,
        integrationId: 1,
        integration: { ownerName: 'owner', repositoryName: 'repo' },
      },
    ],
    findFirst: async () => ({ title: 'pr', headBranch: 'bugfix/t1747', baseBranch: 'develop' }),
    updateMany: async () => ({ count: 1 }),
  },
  task: {
    findMany: async () => [],
    findUnique: async () => ({ ...h.task }),
    findFirst: async () => ({ workspaceId: null }),
    updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (!taskMatches(a.where)) return { count: 0 };
      Object.assign(h.task, a.data);
      return { count: 1 };
    },
  },
  taskDeliverableCompletion: {
    findFirst: async () => null,
    create: async () => ({}),
    updateMany: async () => ({ count: 0 }),
    deleteMany: async () => ({ count: 0 }),
  },
  workflowQueueItem: {
    findMany: async (a: { where: QWhere }) => qMatch(a.where).map((i) => ({ ...i })),
    count: async (a: { where: QWhere }) => qMatch(a.where).length,
    updateMany: async (a: { where: QWhere; data: Partial<QItem> }) => {
      const hit = qMatch(a.where);
      for (const i of hit) Object.assign(i, a.data);
      return { count: hit.length };
    },
  },
  workflowTransition: {
    count: async (a: { where: Where }) => matching(a.where).length,
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    // Honours select, so a column the production read leaves out is absent here too.
    findMany: async (a: { where: Where; select?: Partial<Record<keyof Row, true>> }) =>
      matching(a.where).map((r) => (a.select ? pickCols(r, a.select) : r)),
    create: async (a: { data: Omit<Row, 'id' | 'createdAt'> }) => {
      h.rows.push({ ...a.data, id: h.rows.length + 1, createdAt: at() });
      return {};
    },
  },
  activityLog: {
    findFirst: async (a: { where: { taskId: number; action: string; createdAt?: DateWhere } }) =>
      h.logs
        .filter((l) => l.taskId === a.where.taskId && l.action === a.where.action)
        .filter((l) => inDate(l.createdAt, a.where.createdAt))
        .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0] ?? null,
    create: async (a: { data: { taskId: number; action: string; metadata: string } }) => {
      h.logs.push({ ...a.data, createdAt: at() });
      return {};
    },
  },
  agentExecutionConfig: { findUnique: async () => null },
  userSettings: { findFirst: async () => null },
  themeAutoRun: { findFirst: async () => null },
  agentExecution: {
    findFirst: async () => ({ id: 1, status: 'completed', startedAt: null }),
    count: async () => h.runningAgents,
  },
  notification: { findFirst: async () => null, create: async () => ({}) },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    h.beforeTx?.();
    const snapshot = {
      task: { ...h.task },
      rows: [...h.rows],
      items: h.items.map((i) => ({ ...i })),
    };
    try {
      return await fn(db);
    } catch (err) {
      Object.assign(h, snapshot);
      throw err;
    }
  },
};

export const causes = () => h.rows.map((r) => r.cause);
export const settledMeta = () =>
  JSON.parse(h.rows.find((r) => r.cause === 'ci_repair_settled')?.metadata ?? 'null');
