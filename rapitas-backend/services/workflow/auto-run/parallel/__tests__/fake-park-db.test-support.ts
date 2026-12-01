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
      findMany: async () => [],
      findFirst: async () => null,
    },
  };
  return { prisma, runs, items: opts.items, transitions, autoRunWrites: tar.writes };
}
