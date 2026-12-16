/**
 * solo-drain.test-support
 *
 * In-memory slice of the DB the solo-drain case table (task 1777) touches: two
 * themes on one repository, their running sets, tasks with plans, queue items,
 * open PRs and WorkflowTransition rows. Test-only.
 */
import type { PrismaClient } from '../../../../../../generated/prisma-postgres';
import { pickSelectableCandidate } from '../../../auto-run-selection-pick';
import type { ScopeOverlapContext, SelectionResult } from '../../../auto-run-selection-types';
import { buildParallelFilter } from '../../parallel-filter';
import { fakeThemeAutoRun, runningRow } from '../../__tests__/fake-theme-auto-run.test-support';

export const T0 = Date.parse('2026-12-04T10:00:00.000Z');
export const MIN = 60_000;

/** The any-scoped candidate, an ordinary candidate and the running task. */
export const ANY_FILE = 'rapitas-backend/tsconfig.json';
export const OTHER_FILE = 'rapitas-backend/services/other/other.ts';
export const RUNNING_FILE = 'rapitas-backend/services/running/running.ts';

export const planOf = (...files: string[]): string =>
  `# plan\n\n\`\`\`json:plan-declaration\n${JSON.stringify({
    version: 1,
    files,
    commands: [],
    externalHosts: [],
  })}\n\`\`\`\n`;

export interface FakeTask {
  id: number;
  themeId: number;
  status: string;
  workflowStatus: string | null;
  priority: string;
  plan: string | null;
  description: string;
  haltReason: string | null;
  autoRunExcluded: boolean;
  unmetDependency: boolean;
  workflowDisabled?: boolean;
}

export interface FakeTransition {
  id: number;
  taskId: number;
  cause: string;
  createdAt: Date;
  metadata: string;
  fromStatus: string | null;
  toStatus: string;
}

export interface FakeItem {
  id: number;
  taskId: number;
  themeId: number;
  status: string;
  result: string | null;
  priority: number;
}

export const task = (id: number, over: Partial<FakeTask> = {}): FakeTask => ({
  id,
  themeId: 1,
  status: 'todo',
  workflowStatus: 'plan_approved',
  priority: 'medium',
  plan: planOf(OTHER_FILE),
  description: '',
  haltReason: null,
  autoRunExcluded: false,
  unmetDependency: false,
  ...over,
});

type Where = Record<string, unknown>;

function hit(value: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (cond && typeof cond === 'object') {
    const c = cond as { in?: unknown[]; notIn?: unknown[]; not?: unknown } & {
      startsWith?: string;
      contains?: string;
    };
    if (c.in && !c.in.includes(value)) return false;
    if (c.notIn && c.notIn.includes(value)) return false;
    if ('not' in c && value === c.not) return false;
    const text = typeof value === 'string' ? value : '';
    if (c.startsWith !== undefined && !text.startsWith(c.startsWith)) return false;
    if (c.contains !== undefined && !text.includes(c.contains)) return false;
    return true;
  }
  return value === cond;
}

function matches(row: object, where: Where = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Where[]).some((c) => matches(row, c));
    if (key === 'NOT') return !matches(row, cond as Where);
    return hit((row as Record<string, unknown>)[key], cond);
  });
}

export interface SoloDbOptions {
  tasks: FakeTask[];
  /** Head task per theme; themes 1 and 2 share one repository. */
  heads?: Record<number, number | null>;
  themeStatus?: Record<number, string>;
  items?: FakeItem[];
  openPrs?: number[];
  globalLimit?: number;
  perThemeLimit?: number;
  transitions?: FakeTransition[];
  /** Dependency table rows: `taskId` waits for `dependsOnTaskId`. */
  waits?: Array<{ taskId: number; dependsOnTaskId: number }>;
}

/**
 * Build the fake client and its mutable tables.
 *
 * @param opts - Rows / 行
 * @returns The client, tables and a clock-aware seeding helper / 偽クライアントと表
 */
export function soloDb(opts: SoloDbOptions) {
  const tasks = opts.tasks;
  const items = opts.items ?? [];
  const openPrs = opts.openPrs ?? [];
  const transitions: FakeTransition[] = opts.transitions ?? [];
  const themes = [1, 2].map((id) => ({ id, workingDirectory: 'Z:/solo-drain-fake/repo' }));
  const runs = themes.map((t) =>
    runningRow({
      themeId: t.id,
      status: opts.themeStatus?.[t.id] ?? 'running',
      currentTaskId: opts.heads?.[t.id] ?? null,
      companionTasksJson: '[]',
    }),
  );
  const byIdDesc = (rows: FakeTransition[]) =>
    [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);
  const addTransition = (data: Partial<FakeTransition> & { taskId: number; cause: string }) => {
    const row: FakeTransition = {
      id: transitions.length + 1,
      createdAt: new Date(),
      metadata: '{}',
      fromStatus: null,
      toStatus: 'plan_approved',
      ...data,
    };
    transitions.push(row);
    return row;
  };
  const planRow = (t: FakeTask) => ({ taskId: t.id, content: t.plan });
  const prisma = {
    theme: {
      findUnique: async (a: { where: { id: number } }) =>
        themes.find((t) => t.id === a.where.id) ?? null,
      findMany: async () => themes,
    },
    themeAutoRun: fakeThemeAutoRun(runs).model,
    userSettings: {
      findFirst: async () => ({
        autoRunMaxConcurrency: opts.globalLimit ?? 3,
        autoRunMaxConcurrencyPerTheme: opts.perThemeLimit ?? opts.globalLimit ?? 3,
        workflowDisabledGlobally: false,
      }),
    },
    task: {
      findUnique: async (a: { where: { id: number } }) => {
        const row = tasks.find((t) => t.id === a.where.id);
        if (!row) return null;
        // The unfinished prerequisites, as the relation read of the real client returns them.
        return { ...row, dependencies: row.unmetDependency ? [{ dependsOnTaskId: 99 }] : [] };
      },
      findMany: async (a: { where: Where }) => {
        const { themeId, id, AND } = a.where;
        // The candidate query is the only one with an AND clause here.
        if (!AND) return tasks.filter((t) => matches(t, { id }));
        return tasks.filter(
          (t) =>
            t.themeId === themeId &&
            ['todo', 'in-progress'].includes(t.status) &&
            t.workflowStatus !== 'awaiting_question' &&
            !t.autoRunExcluded &&
            !t.unmetDependency &&
            hit(t.id, id),
        );
      },
      count: async () => 0,
    },
    workflowFile: {
      findUnique: async (a: { where: { taskId_fileType: { taskId: number } } }) => {
        const t = tasks.find((x) => x.id === a.where.taskId_fileType.taskId);
        return t?.plan ? planRow(t) : null;
      },
      findMany: async (a: { where: { taskId: { in: number[] } } }) =>
        tasks.filter((t) => t.plan && a.where.taskId.in.includes(t.id)).map(planRow),
    },
    taskDependency: {
      findFirst: async () => null,
      findMany: async (a: { where: { taskId: { in: number[] }; dependsOnTaskId: number } }) =>
        (opts.waits ?? [])
          .filter(
            (w) =>
              a.where.taskId.in.includes(w.taskId) && w.dependsOnTaskId === a.where.dependsOnTaskId,
          )
          .map((w) => ({ taskId: w.taskId })),
    },
    gitHubPullRequest: {
      findMany: async () => openPrs.map((prNumber) => ({ prNumber })),
    },
    workflowQueueItem: {
      findMany: async (a: { where?: Where } = {}) => items.filter((i) => matches(i, a.where)),
      updateMany: async (a: { where: Where; data: Partial<FakeItem> }) => {
        const rows = items.filter((i) => matches(i, a.where));
        for (const r of rows) Object.assign(r, a.data);
        return { count: rows.length };
      },
      count: async (a: { where?: Where } = {}) => items.filter((i) => matches(i, a.where)).length,
    },
    workflowTransition: {
      create: async (a: { data: Partial<FakeTransition> & { taskId: number; cause: string } }) =>
        addTransition(a.data),
      findMany: async (a: { where: Where }) => {
        const { task: themeFilter, ...where } = a.where as Where & {
          task?: { themeId: { in: number[] } };
        };
        const rows = transitions
          .filter((r) => matches(r, where))
          .map((r) => ({ ...r, task: tasks.find((t) => t.id === r.taskId) }))
          .filter(
            (r) => !themeFilter || themeFilter.themeId.in.includes(r.task?.themeId as number),
          );
        const asc = byIdDesc(rows).reverse();
        const orderBy = JSON.stringify((a as { orderBy?: unknown }).orderBy ?? {});
        return orderBy.includes('desc') ? byIdDesc(rows) : asc;
      },
      findFirst: async (a: { where: Where }) =>
        byIdDesc(transitions.filter((r) => matches(r, a.where)))[0] ?? null,
    },
  };
  const client = prisma as unknown as PrismaClient;
  return { prisma, client, tasks, items, openPrs, runs, transitions, addTransition };
}

export type SoloDb = ReturnType<typeof soloDb>;

/**
 * Seed an open wait of `taskId` that started at `T0 + atMs`.
 *
 * @param db - Fake DB / 偽DB
 * @param taskId - Waiting task / 待っているタスク
 * @param atMs - Offset from T0 / T0 からの差
 */
export function seedWait(db: SoloDb, taskId: number, atMs = 0): void {
  db.addTransition({ taskId, cause: 'solo_wait_started', createdAt: new Date(T0 + atMs) });
}

/** The solo-wait rows of one task as `cause` or `cause:reason`. */
export function waitRows(db: SoloDb, taskId: number): string[] {
  return db.transitions
    .filter((t) => t.taskId === taskId && t.cause.startsWith('solo_wait_'))
    .map((t) => {
      if (t.cause === 'solo_wait_started') return 'started';
      return `ended:${(JSON.parse(t.metadata) as { reason?: string }).reason}`;
    });
}

/**
 * One selection of `themeId` at `T0 + atMs`, wired like the scheduler: the
 * theme's candidates in priority order and, when anything runs, the real
 * parallel filter against it.
 *
 * @param db - Fake DB / 偽DB
 * @param themeId - Selecting theme / 選定するテーマ
 * @param atMs - Offset from T0 / T0 からの差
 * @param scopeOverlap - Open-PR context / オープンPRの文脈
 * @returns Selection result / 選定結果
 */
export async function select(
  db: SoloDb,
  themeId: number,
  atMs: number,
  scopeOverlap?: ScopeOverlapContext,
): Promise<SelectionResult> {
  const now = () => new Date(T0 + atMs);
  const running = db.runs.flatMap((r) =>
    r.currentTaskId == null ? [] : [{ taskId: r.currentTaskId, themeId: r.themeId }],
  );
  const rank = (p: string) => ['urgent', 'high', 'medium', 'low'].indexOf(p);
  const eligible = db.tasks
    .filter(
      (t) =>
        t.themeId === themeId &&
        ['todo', 'in-progress'].includes(t.status) &&
        t.workflowStatus !== 'awaiting_question' &&
        !t.autoRunExcluded &&
        !t.unmetDependency &&
        !t.haltReason &&
        !running.some((r) => r.taskId === t.id),
    )
    .sort((a, b) => rank(a.priority) - rank(b.priority));
  const parallelFilter = running.length
    ? buildParallelFilter(
        db.client,
        running.map((r) => ({ taskId: r.taskId, sameTheme: r.themeId === themeId })),
        null,
        { readPlan: async (id) => db.tasks.find((t) => t.id === id)?.plan ?? null },
      )
    : undefined;
  const options = { parallelFilter, scopeOverlap, now, parked: { now } };
  return pickSelectableCandidate(db.client, themeId, eligible, options);
}
