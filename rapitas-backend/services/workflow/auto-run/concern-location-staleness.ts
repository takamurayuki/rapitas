/**
 * concern-location-staleness
 *
 * Decides whether the file a concern points at is gone from the theme's working
 * directory, so the backlog promoter can retire the concern instead of spending
 * agent phases on a finding about code that no longer exists. NOT responsible
 * for judging whether a finding about an existing file still holds.
 *
 * NOTE: Measured 2026-12-15 on the deployed check: 2 of 269 open concerns were
 * retired. An earlier count of 25 was wrong: it treated a bare file name (no
 * directory) as missing. Bare names stay unchecked here for that reason.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../../../config/logger';

const log = createLogger('auto-run:concern-location-staleness');

/** A merge the primary checkout has not pulled yet looks like a missing file. */
const MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** Statuses under which the origin task's branch can no longer bring the file in. */
const CLOSED_STATUSES = new Set(['done', 'cancelled']);
const SKIPPED_DIRS = new Set(['node_modules']);

/** The part of a concern this check reads. */
export interface LocatedConcern {
  location?: string | null;
  originTaskId?: number | null;
  themeId?: number | null;
  createdAt: Date | string | number | null | undefined;
}

/** Injectable lookups for tests. */
export interface LocationDeps {
  now: () => number;
  workdirOf: (themeId: number) => Promise<string | null>;
  /** Top-level directories a repo-relative path may be written from. */
  subdirsOf: (workdir: string) => string[];
  exists: (path: string) => boolean;
  taskStatusOf: (taskId: number) => Promise<string | null>;
}

// Lazy prisma: keeps this module out of the promoter's static import graph
// (its tests partial-mock config/database and a static import breaks them).
const defaultDeps: LocationDeps = {
  now: () => Date.now(),
  workdirOf: async (themeId) => {
    const { prisma } = await import('../../../config');
    const theme = await prisma.theme.findUnique({
      where: { id: themeId },
      select: { workingDirectory: true },
    });
    return theme?.workingDirectory?.trim() || null;
  },
  subdirsOf: (workdir) =>
    readdirSync(workdir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIPPED_DIRS.has(e.name))
      .map((e) => e.name),
  exists: (path) => existsSync(path),
  taskStatusOf: async (taskId) => {
    const { prisma } = await import('../../../config');
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { status: true } });
    return task?.status ?? null;
  },
};

/**
 * The repo-relative file path a location names, when it names exactly one.
 *
 * @param location - `Concern.location`. / 懸念の場所
 * @returns Path with forward slashes, or null when not a checkable file path. / 確かめられるパス、無ければ null
 */
export function pathOfLocation(location: string | null | undefined): string | null {
  const first =
    (location ?? '')
      .trim()
      .split(/[\s:(]/)[0]
      ?.replace(/\\/g, '/') ?? '';
  // NOTE: A drive path loses its colon in the split above and would read as relative.
  if (/^[A-Za-z]:/.test((location ?? '').trim())) return null;
  if (!first.includes('/') || first.startsWith('/')) return null;
  if (first.split('/').includes('..') || /[*?[\]{}]/.test(first)) return null;
  // A file, not a directory or an area: the last segment carries an extension.
  if (!/[^/]\.[A-Za-z0-9]{1,5}$/.test(first)) return null;
  return first;
}

/**
 * Whether the concern's file is gone from the working directory.
 *
 * Fails OPEN: only a file found nowhere, for a concern at least a day old whose
 * origin task can no longer bring it in, is `true`. Anything else that cannot
 * be decided is `null` and the caller promotes as it always has.
 *
 * @param concern - Location, origin task, theme and filing time. / 懸念
 * @param deps - Test overrides. / テスト用差し替え
 * @returns true = gone, false = present, null = unknown. / 消えている / ある / 不明
 */
export async function isConcernLocationGone(
  concern: LocatedConcern,
  deps: Partial<LocationDeps> = {},
): Promise<boolean | null> {
  const d: LocationDeps = { ...defaultDeps, ...deps };
  const path = pathOfLocation(concern.location);
  if (!path || concern.themeId == null) return null;
  const created = concern.createdAt ? new Date(concern.createdAt).getTime() : NaN;
  if (!Number.isFinite(created)) return null;
  try {
    const workdir = await d.workdirOf(concern.themeId);
    if (!workdir) return null;
    const roots = [workdir, ...d.subdirsOf(workdir).map((dir) => join(workdir, dir))];
    const candidates = roots.map((root) => join(root, path).replace(/\\/g, '/'));
    if (candidates.some((candidate) => d.exists(candidate))) return false;
    if (d.now() - created < MIN_AGE_MS) return null;
    if (concern.originTaskId != null) {
      const status = await d.taskStatusOf(concern.originTaskId);
      if (status != null && !CLOSED_STATUSES.has(status)) return null;
    }
    return true;
  } catch (err) {
    log.warn({ err, location: concern.location }, '[concern-location] check failed — promoting');
    return null;
  }
}

/** What {@link retireConcernIfLocationGone} writes; injectable for tests. */
export interface RetireDeps {
  isGone: (concern: LocatedConcern) => Promise<boolean | null>;
  markResolved: (concernId: number) => Promise<unknown>;
  record: (themeId: number, concernId: number) => void;
}

// Lazy imports: concern-backlog-service is mocked whole by the promoter's tests.
const defaultRetireDeps: RetireDeps = {
  isGone: (concern) => isConcernLocationGone(concern),
  markResolved: async (concernId) => {
    const { markConcernResolved } = await import('../../memory/concern-backlog-service');
    return markConcernResolved(concernId, true);
  },
  record: (themeId, concernId) => {
    void import('../../observability').then(({ logCycleEvent }) =>
      logCycleEvent('backlog.concern_stale_resolved', {
        theme: themeId,
        kind: 'concern',
        concernId,
        msg: 'the file the concern points at is gone; resolved instead of promoted',
      }),
    );
  },
};

/**
 * Resolve a concern whose file is gone, instead of promoting it.
 *
 * Resolved, not skipped: the promoter picks one concern at a time, so a skipped
 * one would be picked again every cycle. A failed write promotes as before.
 *
 * @param themeId - Theme the concern belongs to. / 対象テーマID
 * @param concern - The concern about to be promoted. / 起票しようとしている懸念
 * @param deps - Test overrides. / テスト用差し替え
 * @returns true when it was retired. / 退けたら true
 */
export async function retireConcernIfLocationGone(
  themeId: number,
  concern: LocatedConcern & { id: number },
  deps: Partial<RetireDeps> = {},
): Promise<boolean> {
  const d: RetireDeps = { ...defaultRetireDeps, ...deps };
  if ((await d.isGone(concern)) !== true) return false;
  try {
    await d.markResolved(concern.id);
  } catch (err) {
    log.warn({ err, concernId: concern.id }, '[concern-location] could not resolve — promoting');
    return false;
  }
  d.record(themeId, concern.id);
  log.info(
    { themeId, concernId: concern.id, location: concern.location },
    '[concern-location] retired',
  );
  return true;
}
