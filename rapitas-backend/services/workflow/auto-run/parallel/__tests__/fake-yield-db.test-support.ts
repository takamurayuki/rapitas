/**
 * fake-yield-db.test-support
 *
 * Task 2098: module mocks and an in-memory DB for the headless-theme yield tests.
 * Theme 1 (X) runs head 10 with companion candidate 11; theme 2 (Y) has no head.
 * The where-matcher covers only the operators selection uses. Every write call is
 * recorded so a read-only judgement can be asserted to write nothing. Test-only.
 */
import { mock } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';

type Row = Record<string, unknown>;

/** Switches and records shared by the mocks. */
export const state = {
  db: null as unknown as PrismaClient,
  enqueued: [] as number[],
  events: [] as Array<{ evt: string; fields: Row }>,
  restartWait: false,
  barrierEnabled: false,
  busy: false,
};

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const logger = await import('../../../../../config/logger');
mock.module('../../../../../config/logger', () => ({ ...logger, createLogger: () => quiet }));
mock.module('../../../../observability', () => ({
  logCycleEvent: (evt: string, fields: Row) => state.events.push({ evt, fields }),
}));
mock.module('../../../workflow-queue', () => ({
  WorkflowQueueService: {
    getInstance: () => ({
      enqueue: async (item: { taskId: number }) => {
        state.enqueued.push(item.taskId);
      },
      getMaxConcurrency: () => 2,
    }),
  },
}));
mock.module('../../../../agents/stop-task-agents', () => ({
  stopTaskTreeAgents: async () => ({ executionIds: [] }),
}));
const proxyPrisma = new Proxy(
  {},
  { get: (_t, key) => (state.db as unknown as Row)[key as string] },
);
mock.module('../../../../../config/database', () => ({ prisma: proxyPrisma }));
const config = await import('../../../../../config');
mock.module('../../../../../config', () => ({ ...config, prisma: proxyPrisma }));
const restartWait = await import('../../../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => state.restartWait,
}));
const barrier = await import('../../../../scheduling/merge-barrier/merge-barrier');
mock.module('../../../../scheduling/merge-barrier/merge-barrier', () => ({
  ...barrier,
  readMergeBarrierEnabled: () => state.barrierEnabled,
}));
mock.module('../../../../scheduling/calendar-slot/calendar-store', () => ({
  getSyncState: async () => ({ lastStatus: 'ok', lastSyncedAt: new Date() }),
  listBusyBlocks: async () =>
    state.busy
      ? [{ startAt: new Date(Date.now() - 60_000), endAt: new Date(Date.now() + 3_600_000) }]
      : [],
}));
mock.module('../../dev-restart-on-dry', () => ({ maybeRestartForUpdate: async () => false }));

const OPERATORS = ['in', 'notIn', 'not', 'contains', 'startsWith', 'gte', 'none'];

function hit(value: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
    return (value ?? null) === cond;
  }
  const c = cond as Row;
  if (!Object.keys(c).some((k) => OPERATORS.includes(k))) {
    return value != null && matches(value as Row, c);
  }
  if (c.in && !(c.in as unknown[]).includes(value)) return false;
  if (c.notIn && (c.notIn as unknown[]).includes(value)) return false;
  if ('not' in c && hit(value, c.not)) return false;
  if (c.contains !== undefined && !String(value ?? '').includes(c.contains as string)) return false;
  if (c.startsWith !== undefined && !String(value ?? '').startsWith(c.startsWith as string)) {
    return false;
  }
  if (c.gte !== undefined && !((value as number) >= (c.gte as number))) return false;
  if (c.none && (value as Row[]).some((v) => matches(v, c.none as Row))) return false;
  return true;
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return ([cond].flat() as Row[]).every((c) => matches(row, c));
    if (key === 'OR') return (cond as Row[]).some((c) => matches(row, c));
    if (key === 'NOT') return !matches(row, cond as Row);
    return hit(row[key], cond);
  });
}

/** Tables of one test; rows are mutated in place. */
export interface Tables {
  runs: Row[];
  tasks: Row[];
  items: Row[];
  transitions: Row[];
  plans: Record<number, string>;
  themes: Row[];
  prs: Row[];
  writes: string[];
  settings: Row;
}

/**
 * A theme run row.
 *
 * @param themeId - Theme / テーマID
 * @param over - Field overrides / 上書き
 * @returns Row / 行
 */
export const run = (themeId: number, over: Row = {}): Row => ({
  themeId,
  status: 'running',
  enabled: true,
  currentTaskId: null,
  companionTasksJson: null,
  processedCount: 0,
  lastRunAt: null,
  lastError: null,
  order: 'priority',
  ...over,
});

/**
 * A top-level task row; `deps` lists prerequisite task ids.
 *
 * @param id - Task / タスクID
 * @param themeId - Theme / テーマID
 * @param over - Field overrides / 上書き
 * @returns Row / 行
 */
export const task = (id: number, themeId: number, over: Row = {}): Row => ({
  id,
  themeId,
  title: 'task',
  githubPrId: null,
  status: 'todo',
  workflowStatus: null,
  workflowMode: null,
  priority: 'medium',
  createdAt: new Date(1_000 + id),
  complexityScore: null,
  labels: null,
  description: null,
  workflowDisabled: false,
  autoRunExcluded: false,
  parentId: null,
  haltReason: null,
  deps: [],
  ...over,
});

/**
 * A queue item row.
 *
 * @param id - Item / 項目ID
 * @param taskId - Task / タスクID
 * @param over - Field overrides / 上書き
 * @returns Row / 行
 */
export const item = (id: number, taskId: number, over: Row = {}): Row => ({
  id,
  taskId,
  themeId: 2,
  status: 'queued',
  result: null,
  priority: 50,
  currentPhase: 'plan_approved',
  orchestraSessionId: null,
  dependencies: '[]',
  queuedAt: new Date(5_000),
  startedAt: null,
  ...over,
});

/**
 * Initial tables: X = theme 1 (head 10, candidate 11), Y = theme 2 (no head, no task).
 *
 * @returns Tables / 表
 */
export function baseTables(): Tables {
  return {
    runs: [run(1, { currentTaskId: 10 }), run(2)],
    tasks: [task(10, 1, { status: 'in-progress' }), task(11, 1)],
    items: [],
    transitions: [],
    plans: {
      10: '- `rapitas-backend/services/alpha/a.ts`',
      11: '- `rapitas-frontend/src/beta/b.tsx`',
    },
    themes: [
      { id: 1, workingDirectory: 'C:/repo-x' },
      { id: 2, workingDirectory: 'C:/repo-y' },
    ],
    prs: [],
    writes: [],
    settings: { autoRunMaxConcurrency: 2, autoRunMaxConcurrencyPerTheme: 2 },
  };
}

/**
 * Build the client over the tables and make it the process-wide one.
 *
 * @param t - Tables / 表
 * @returns Fake client / 偽クライアント
 */
export function fakeDb(t: Tables): PrismaClient {
  const model = (name: string, rows: () => Row[]) => {
    const find = async (a: { where?: Row } = {}) => rows().filter((r) => matches(r, a.where));
    const write = (op: string) => t.writes.push(`${name}.${op}`);
    const update = async (a: { where: Row; data: Row }, table: Row[]) => {
      let count = 0;
      for (const row of table) {
        if (!matches(row, a.where)) continue;
        count++;
        Object.assign(row, a.data);
      }
      return { count };
    };
    return {
      findMany: find,
      findFirst: async (a: { where?: Row; orderBy?: Row } = {}) => {
        const found = await find(a);
        return (a.orderBy?.id === 'desc' ? found[found.length - 1] : found[0]) ?? null;
      },
      findUnique: async (a: { where: Row }) => (await find(a))[0] ?? null,
      count: async (a: { where?: Row } = {}) => (await find(a)).length,
      create: async (a: { data: Row }) => {
        write('create');
        return a.data;
      },
      upsert: async () => write('upsert'),
      update: async (a: { where: Row; data: Row }) => {
        write('update');
        return update(a, stored(name));
      },
      updateMany: async (a: { where: Row; data: Row }) => {
        write('updateMany');
        return update(a, stored(name));
      },
    };
  };
  const stored = (name: string): Row[] =>
    ({ themeAutoRun: t.runs, task: t.tasks, workflowQueueItem: t.items })[name] ?? [];
  const taskView = (): Row[] =>
    t.tasks.map((row) => ({
      ...row,
      dependencies: (row.deps as number[]).map((id) => ({
        dependsOnTaskId: id,
        dependsOn: t.tasks.find((x) => x.id === id),
      })),
    }));
  // Updates must reach the stored rows, not the computed view.
  const tasks = model('task', taskView);
  const db = {
    userSettings: { findFirst: async () => t.settings },
    themeAutoRun: model('themeAutoRun', () => t.runs),
    task: tasks,
    workflowQueueItem: model('workflowQueueItem', () => t.items),
    workflowTransition: model('workflowTransition', () =>
      t.transitions.map((r) => ({ ...r, task: t.tasks.find((x) => x.id === r.taskId) })),
    ),
    workflowFile: {
      findMany: async (a: { where: { taskId: { in: number[] } } }) =>
        a.where.taskId.in
          .filter((id) => t.plans[id] != null)
          .map((taskId) => ({ taskId, content: t.plans[taskId] })),
      findUnique: async (a: { where: { taskId_fileType: { taskId: number } } }) => {
        const content = t.plans[a.where.taskId_fileType.taskId];
        return content == null ? null : { content };
      },
    },
    theme: model('theme', () => t.themes),
    taskDependency: { findFirst: async () => null, findMany: async () => [] },
    agentExecution: { findMany: async () => [] },
    gitHubPullRequest: model('gitHubPullRequest', () => t.prs),
    activityLog: model('activityLog', () => []),
    $transaction: async (op: (tx: unknown) => Promise<unknown>) => op(client),
  };
  // Tables the decision check reads but these tests never fill answer as empty.
  const client: unknown = new Proxy(db as Row, {
    get: (target, key) => target[key as string] ?? model(String(key), () => []),
  });
  state.db = client as PrismaClient;
  return state.db;
}

/** Forget what the previous test recorded and switched on. */
export function resetState(): void {
  state.enqueued.length = 0;
  state.events.length = 0;
  state.restartWait = false;
  state.barrierEnabled = false;
  state.busy = false;
}
