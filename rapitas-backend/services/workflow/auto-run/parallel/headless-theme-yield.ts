/**
 * headless-theme-yield
 *
 * Task 2098: whether another running theme with no head has work it could start
 * now, so the last global slot is left to it instead of a companion. Walks that
 * theme's head path read-only: it writes nothing, and the selection rules are
 * selectNextTask's own. Not responsible for starting the other theme's task.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { logCycleEvent } from '../../../observability';
import { isDispatchHeldByRestartWait } from '../../../scheduling/auto-restart-merged-code/boundary/restart-hold-state';
import { isValidCompanionJson } from './companion-json';
import { reservationMembers, type ThemeReservation } from './theme-active-set-reservation';

const log = createLogger('headless-theme-yield');

const LOG_INTERVAL_MS = 300_000;
const lastLogged = new Map<string, number>();

/** The same client, except that the legacy CI-repair recovery writes no queue row. */
function withoutQueueWrites(prisma: PrismaClient): PrismaClient {
  const bound = (target: object, key: string | symbol): unknown => {
    const value = Reflect.get(target, key) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const queue = new Proxy(prisma.workflowQueueItem, {
    get: (target, key) => (key === 'updateMany' ? async () => ({ count: 1 }) : bound(target, key)),
  });
  return new Proxy(prisma, {
    get: (target, key) => (key === 'workflowQueueItem' ? queue : Reflect.get(target, key)),
  });
}

/**
 * Whether a headless theme's head path would start something now. The order of
 * the holds is the one of that path.
 */
async function canStartHead(
  prisma: PrismaClient,
  run: ThemeReservation,
  globalActive: number,
): Promise<boolean> {
  const themeId = run.themeId;
  // Lazy imports: only a headless running theme needs this graph.
  const gates = await import('../auto-run-advance-gates');
  if (await gates.peekCalendarHold(themeId)) return false;

  // A repair or a returned continuation is dispatched by the queue, so the
  // open-PR and merge-barrier holds below do not apply to it.
  const admission = await import('../ci-wait/ci-repair-admission');
  const [repair] = await admission.pendingRepairs(withoutQueueWrites(prisma), themeId);
  const capacity = await admission.readCapacity(prisma, themeId);
  if (!capacity) return false;
  if (repair) return admission.hasCapacity(capacity, repair.taskId);
  const { findResumeCandidate } = await import('../ci-wait/ci-repair-resume-candidate');
  const resume = await findResumeCandidate(prisma, themeId);
  if (resume) return admission.hasCapacity(capacity, resume.taskId);

  const prs = await import('../open-pr-files-cache');
  const scope = await import('../auto-run-advance-scope');
  const repositoryPrs = await prs.getOpenAutoPrsForRepository(prisma, themeId);
  const overlap = await scope.buildScopeOverlapContext(prisma, themeId, repositoryPrs);
  if (overlap?.ciWaitUnknown) return false;
  const barrierPrs = (await prs.getOpenAutoPrsForTheme(prisma, themeId)).filter(
    (pr) => !overlap?.confirmedCiWaitPrs.has(pr.prNumber),
  );
  if (gates.peekMergeBarrierHold(themeId, barrierPrs)) return false;

  const { collectHeadSkipIds } = await import('../tick/head-selection-outcome');
  const { buildHeadParallelFilter } = await import('./head-parallel-filter');
  const { selectNextTask } = await import('../auto-run-selection');
  const peerFilter = await buildHeadParallelFilter(prisma, themeId);
  const result = await selectNextTask(
    prisma,
    themeId,
    run.order === 'created' ? 'created' : 'priority',
    await collectHeadSkipIds(prisma, themeId),
    globalActive,
    null,
    overlap,
    scope.filterCiWaitOverlap(overlap, peerFilter),
    { readOnly: true },
  );
  return result.found && admission.hasCapacity(capacity, result.taskId);
}

/**
 * Find the theme the last global slot belongs to. A theme that cannot be read is
 * passed over, so a failure never keeps the slot empty.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme about to take a companion / 同伴を入れようとするテーマ
 * @param globalActive - Global active count that theme judged on / グローバルアクティブ数
 * @returns The theme to yield to, or null / 譲るテーマIDか null
 */
export async function findThemeToYieldTo(
  prisma: PrismaClient,
  themeId: number,
  globalActive: number,
): Promise<number | null> {
  if (isDispatchHeldByRestartWait()) return null;
  let runs: ThemeReservation[];
  try {
    runs = await prisma.themeAutoRun.findMany({
      where: { status: 'running', themeId: { not: themeId } },
    });
  } catch (err) {
    log.warn({ err, themeId }, 'other themes unreadable — not yielding');
    return null;
  }
  const headless = runs
    .filter(
      (run) =>
        run.enabled !== false &&
        isValidCompanionJson(run.companionTasksJson) &&
        reservationMembers(run).length === 0,
    )
    .sort((a, b) => a.themeId - b.themeId);
  for (const run of headless) {
    try {
      if (!(await canStartHead(prisma, run, globalActive))) continue;
    } catch (err) {
      log.warn({ err, themeId, otherThemeId: run.themeId }, 'theme unreadable — not yielding');
      continue;
    }
    logYield(themeId, run.themeId);
    return run.themeId;
  }
  return null;
}

/** The tick reaches this every 12 s; one line per pair and interval is enough. */
function logYield(themeId: number, yieldTo: number): void {
  const key = `${themeId}:${yieldTo}`;
  const last = lastLogged.get(key);
  if (last !== undefined && Date.now() - last < LOG_INTERVAL_MS) return;
  lastLogged.set(key, Date.now());
  logCycleEvent('task.deferred', {
    theme: themeId,
    cause: 'yield_headless_theme',
    yieldTo,
    msg: 'last global slot left to a theme with no head and startable work',
  });
}
