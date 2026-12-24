/**
 * Page view routes
 *
 * Records which screens were opened and reports the count per screen.
 * Not responsible for the behavior summaries built by user-behavior-service.
 */
import { Elysia } from 'elysia';
import { prisma } from '../../config/database';

const ACTION_TYPE = 'page_viewed';
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 90;
const MAX_PATH_LENGTH = 200;

/** The slice of the UserBehavior table this router uses. */
export interface PageViewStore {
  create(args: { data: { actionType: string; metadata: string } }): Promise<unknown>;
  findMany(args: {
    where: { actionType: string; createdAt: { gte: Date } };
    select: { metadata: true };
  }): Promise<{ metadata: string | null }[]>;
}

/** Collaborators of the router; tests inject them instead of mocking Prisma. */
export interface PageViewRouteDeps {
  store?: PageViewStore;
  now?: () => Date;
}

const defaultStore: PageViewStore = {
  create: (args) => prisma.userBehavior.create(args),
  findMany: (args) => prisma.userBehavior.findMany(args),
};

/** The path without query or fragment, or null when it is not a storable path. */
function parsePath(body: unknown): string | null {
  const raw = (body as { path?: unknown } | null)?.path;
  if (typeof raw !== 'string') return null;
  const path = raw.split(/[?#]/, 1)[0];
  return path.startsWith('/') && path.length <= MAX_PATH_LENGTH ? path : null;
}

/** The requested window in days, or null when it is not an integer from 1 to 90. */
function parseDays(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_DAYS;
  // Digits are checked before converting: Number() would also accept 5e2 and 0x10.
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const days = Number(raw);
  return days >= 1 && days <= MAX_DAYS ? days : null;
}

function readPath(metadata: string | null): string | null {
  try {
    const path = (JSON.parse(metadata ?? '') as { path?: unknown } | null)?.path;
    return typeof path === 'string' ? path : null;
  } catch {
    return null; // One unreadable row must not hide the counts of the others.
  }
}

function countByPath(rows: { metadata: string | null }[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const path = readPath(row.metadata);
    if (path !== null) counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return [...counts]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1));
}

/**
 * Build the page view router.
 *
 * @param deps - Stand-ins for the table and the clock / 差し替え用の依存
 * @returns Elysia router mounted at /behavior / ルーター
 */
export function createPageViewRoutes(deps: PageViewRouteDeps = {}) {
  const store = deps.store ?? defaultStore;
  const now = deps.now ?? (() => new Date());

  return new Elysia({ prefix: '/behavior' })
    .post('/page-view', async ({ body, set }) => {
      const path = parsePath(body);
      if (path === null) {
        set.status = 400;
        return { error: 'path must start with / and be at most 200 characters' };
      }
      // NOTE: written directly, not through recordBehavior: that attaches a
      // time-of-day context, which would shift the existing behavior summaries.
      await store.create({ data: { actionType: ACTION_TYPE, metadata: JSON.stringify({ path }) } });
      return { success: true };
    })
    .get('/page-views', async ({ query, set }) => {
      const days = parseDays(query.days);
      if (days === null) {
        set.status = 400;
        return { error: 'days must be an integer from 1 to 90' };
      }
      const rows = await store.findMany({
        where: {
          actionType: ACTION_TYPE,
          createdAt: { gte: new Date(now().getTime() - days * DAY_MS) },
        },
        select: { metadata: true },
      });
      return countByPath(rows);
    });
}

export default createPageViewRoutes();
