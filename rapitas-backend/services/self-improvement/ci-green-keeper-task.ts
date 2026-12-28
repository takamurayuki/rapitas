/**
 * CI Green Keeper — repair tasks
 *
 * Identity of a red-CI concern, whether a repair task for it may be created, and
 * which themes hold such a task ready to run. Creates nothing itself: the
 * conversion lives in concern-backlog-mutations.ts.
 *
 * NOTE: Must not import concern-backlog-service or ci-green-keeper-filing —
 * concern-backlog-mutations imports this module, so either would close a cycle.
 */
import { resolve } from 'node:path';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { dedupContentHash } from '../memory/concern-dedup-hash';
import { withTypePrefix } from '../memory/concern-task-title';
import { ADVISORY_JOBS, jobDedupKey } from './ci-green-keeper-jobs';

const log = createLogger('self-improvement:ci-green-keeper');

/** The theme a concern is filed under. */
export type ThemeRef = { id: number; name: string };

export const TITLE_PREFIX = '[CI赤] ';
export const TITLE_SUFFIX = ' が失敗しています';
export const ADVISORY_MARK = ' (advisory)';

const FINISHED = ['done', 'completed', 'failed', 'cancelled', 'archived'];
const DONE = ['done', 'completed'];

/**
 * Title of a red-CI concern. `parseCiRedTitle` reads it back, so change both together.
 *
 * @param themeName - Theme name / テーマ名
 * @param branch - Mainline branch / 本線ブランチ
 * @param workflow - Workflow name / ワークフロー名
 * @param jobName - Set for an advisory job / advisoryジョブの場合のみ
 * @returns Concern title / 題名
 */
export function buildCiRedTitle(
  themeName: string,
  branch: string,
  workflow: string,
  jobName?: string,
): string {
  const target = jobName === undefined ? workflow : `${workflow} / ${jobName}${ADVISORY_MARK}`;
  return `${TITLE_PREFIX}${themeName}/${branch}: ${target}${TITLE_SUFFIX}`;
}

/** What a red-CI concern watches; jobName is null for a workflow concern. */
export interface CiRedTarget {
  branch: string;
  workflow: string;
  jobName: string | null;
}

/**
 * Dedup key of a workflow concern: a red that persists across runs stays one concern.
 *
 * @param themeId - Theme id / テーマID
 * @param workflow - Workflow name / ワークフロー名
 * @returns Stable key / 固定キー
 */
export function workflowDedupKey(themeId: number, workflow: string): string {
  return `ci-red:${themeId}:${workflow}`;
}

/** Why a red workflow gets no new task, and the task that says so. */
export interface CiRedBlocker {
  taskId: number;
  reason: 'unfinished' | 'stale';
}

/** Raised when converting a CI-red concern would duplicate or repeat a repair. */
export class CiRedDuplicateError extends Error {
  readonly taskId: number;
  readonly reason: CiRedBlocker['reason'];

  constructor({ taskId, reason }: CiRedBlocker) {
    super(
      reason === 'unfinished'
        ? `同じワークフローの未完了の修正タスク #${taskId} があるためタスク化しません`
        : `完了済みの修正タスク #${taskId} より前の実行のためタスク化しません`,
    );
    this.name = 'CiRedDuplicateError';
    this.taskId = taskId;
    this.reason = reason;
  }
}

type WatchedTheme = {
  id: number;
  name: string;
  workingDirectory: string | null;
  defaultBranch: string | null;
};

const THEME_SELECT = { id: true, name: true, workingDirectory: true, defaultBranch: true } as const;

const branchOf = (theme: WatchedTheme) => theme.defaultBranch?.trim() || 'develop';

/** Same directory written with other separators or a trailing one is one repository. */
function repoKey(directory: string): string {
  const path = resolve(directory).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/** The theme and every theme watching the same repository and branch. */
async function sameMainlineThemes(themeId: number): Promise<WatchedTheme[]> {
  const own = await prisma.theme.findUnique({ where: { id: themeId }, select: THEME_SELECT });
  if (!own?.workingDirectory) return own ? [own] : [];
  const key = repoKey(own.workingDirectory);
  const all = await prisma.theme.findMany({
    where: { workingDirectory: { not: null } },
    select: THEME_SELECT,
  });
  return all.filter(
    (t) => repoKey(t.workingDirectory ?? '') === key && branchOf(t) === branchOf(own),
  );
}

/**
 * The repair task that forbids a new one for this workflow, across all themes of
 * the same repository and branch. An unfinished task wins over a finished one.
 *
 * @param input.themeId - Theme the red was seen under / 赤を見つけたテーマ
 * @param input.workflow - Workflow name / ワークフロー名
 * @param input.observedAt - When the red run was created; null skips the stale check / 赤runの作成時刻
 * @returns Blocking task, or null when a new task may be created / 止めるタスク、無ければnull
 * @throws When a read fails — the caller must then not create a task. / 読み取り失敗時
 */
export async function findCiRedBlocker(input: {
  themeId: number;
  workflow: string;
  observedAt: Date | null;
}): Promise<CiRedBlocker | null> {
  const { themeId, workflow, observedAt } = input;
  const themes = await sameMainlineThemes(themeId);
  if (themes.length === 0) return null;
  const jobs = ADVISORY_JOBS[workflow] ?? [];
  const hashes = themes.flatMap((t) =>
    [workflowDedupKey(t.id, workflow), ...jobs.map((j) => jobDedupKey(t.id, workflow, j))].map(
      dedupContentHash,
    ),
  );
  const concerns = await prisma.knowledgeEntry.findMany({
    where: { sourceType: 'concern', contentHash: { in: hashes } },
    select: { sourceId: true, tags: true },
  });
  // A "no change needed" completion resolves the concern, leaving only its origin tag.
  const linkedIds = concerns.flatMap((c) =>
    [c.sourceId ?? '', ...(JSON.parse(c.tags || '[]') as string[])].flatMap((value) => {
      const match = value.match(/^(?:task_|no-change-origin:)(\d+)$/);
      return match ? [Number(match[1])] : [];
    }),
  );
  // The title also finds a task whose concern was never linked (crash in between).
  const titles = themes.flatMap((t) =>
    [undefined, ...jobs].map((job) =>
      withTypePrefix('[Bug]', buildCiRedTitle(t.name, branchOf(t), workflow, job)).slice(0, 200),
    ),
  );
  const tasks = await prisma.task.findMany({
    where: {
      OR: [
        { id: { in: linkedIds } },
        { themeId: { in: themes.map((t) => t.id) }, title: { in: titles } },
      ],
    },
    select: { id: true, status: true, completedAt: true, updatedAt: true },
    orderBy: { id: 'desc' },
  });
  const unfinished = tasks.find((t) => !FINISHED.includes(t.status));
  if (unfinished) return { taskId: unfinished.id, reason: 'unfinished' };
  const stale =
    observedAt &&
    tasks.find((t) => DONE.includes(t.status) && observedAt < (t.completedAt ?? t.updatedAt));
  return stale ? { taskId: stale.id, reason: 'stale' } : null;
}

/**
 * Runnable CI-red repair tasks of a theme. They are auto-filed, so the
 * human-origin counters of an idle theme do not see them.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param themeId - Theme id / テーマID
 * @returns Count, 0 when it cannot be read / 件数（読めなければ0）
 */
export async function countCiRedTodo(db: PrismaClient, themeId: number): Promise<number> {
  try {
    const rows = await db.knowledgeEntry.findMany({
      where: {
        themeId,
        sourceType: 'concern',
        sourceId: { startsWith: 'task_' },
        tags: { contains: '"source:ci_watch"' },
      },
      select: { sourceId: true },
    });
    const ids = rows.map((r) => Number(r.sourceId?.slice('task_'.length)));
    if (ids.length === 0) return 0;
    // Loaded on demand: a static import would pull the dependency rules into concern loading.
    const { eligibleTopLevelTodoWhere } = await import('../workflow/auto-run/auto-run-eligibility');
    return await db.task.count({ where: eligibleTopLevelTodoWhere(themeId, { id: { in: ids } }) });
  } catch (err) {
    log.warn({ err, themeId }, '[ci-green-keeper] could not count CI repair tasks');
    return 0;
  }
}
