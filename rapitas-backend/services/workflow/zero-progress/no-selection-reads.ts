/**
 * no-selection-reads
 *
 * The reads behind auto-run-no-selection-watch: the global slot state, the theme's remaining
 * backlog, and whether every selection candidate is parked. Read-only. Not responsible for
 * the episode tracking, cycle events or notifications — the watch owns those.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { classifyThemeWork, type ThemeWorkVerdict } from '../auto-run/auto-run-theme-parked';
import { getGlobalAutoRunActiveCount } from '../auto-run/auto-run-global-active-count';
import { resolveAutoRunMaxConcurrency } from '../auto-run/auto-run-concurrency';
import { readParkedGate } from '../auto-run/parallel/parked-selection';
import { readParkedItems } from '../auto-run/parallel/parked-item';
import { fetchSelectionCandidates } from '../auto-run/tick/candidate-query';

const log = createLogger('no-selection-reads');

/**
 * Whether the global slots are full and none of them belongs to this theme.
 *
 * A read error is reported as `unreadable` so the caller treats it as progressing,
 * matching the other progress signals (no notification from an unreadable state).
 *
 * @param themeId - Theme that selected nothing. / 対象テーマ
 * @returns held when another theme uses every slot, free otherwise, unreadable on error. / 枠の状態
 */
export async function readSlotState(themeId: number): Promise<'held' | 'free' | 'unreadable'> {
  try {
    const [active, concurrency] = await Promise.all([
      getGlobalAutoRunActiveCount(prisma),
      resolveAutoRunMaxConcurrency(prisma),
    ]);
    if (active < concurrency.limit) return 'free';
    const own = await prisma.workflowQueueItem.count({
      where: { themeId, status: { in: ['running', 'waiting_approval'] } },
    });
    return own === 0 ? 'held' : 'free';
  } catch {
    return 'unreadable';
  }
}

/**
 * Classify the theme's own remaining backlog.
 *
 * Returns null on a read error so the caller falls through to the stall report
 * it would have made anyway: an unreadable task list must neither manufacture a
 * "parked" verdict nor silence a real stall.
 *
 * @param themeId - Theme whose backlog to weigh. / 対象テーマ
 * @param opts - ignoreExcluded leaves out tasks excluded from auto-run / 自動実行の対象外を除くか
 * @returns The verdict, or null when the tasks could not be read. / 判定、読めなければ null
 */
export async function readThemeWork(
  themeId: number,
  opts: { ignoreExcluded?: boolean } = {},
): Promise<ThemeWorkVerdict | null> {
  const tasks = await prisma.task
    .findMany({
      where: {
        themeId,
        status: { notIn: ['done', 'completed', 'cancelled'] },
        ...(opts.ignoreExcluded ? { autoRunExcluded: false } : {}),
      },
      select: {
        id: true,
        status: true,
        workflowStatus: true,
        haltReason: true,
        autoRunExcluded: true,
        workflowDisabled: true,
      },
    })
    .catch(() => null);
  if (!tasks) return null;
  // Task 1736 (d2): a plan parked for human approval is pending work a person has to clear,
  // never runnable. On a read error the plain classification stands (a stall is not hidden).
  const awaiting = await readApprovalParkedTaskIds(
    tasks.filter((t) => t.workflowStatus === 'plan_created').map((t) => t.id),
  ).catch(() => new Set<number>());
  if (awaiting.size === 0) return classifyThemeWork(tasks);
  const rest = classifyThemeWork(tasks.filter((t) => !awaiting.has(t.id)));
  const pending = rest.pending + awaiting.size;
  return { parked: rest.runnable === 0 && pending > 0, runnable: rest.runnable, pending };
}

/** Tasks among `taskIds` whose queue item carries an `approval` park mark. */
async function readApprovalParkedTaskIds(taskIds: number[]): Promise<Set<number>> {
  const items = await readParkedItems(prisma, taskIds);
  return new Set(items.filter((i) => i.mark.kind === 'approval').map((i) => i.taskId));
}

/**
 * Whether the theme selects nothing only because every candidate is parked (task 1600) and
 * no task of the theme waits on a human (an `approval` park counts as one, task 1736). Any read error answers null, so an unreadable
 * state never silences a stall.
 *
 * Candidates are read without skip ids: the blocked and halted tasks selection would skip
 * count as human-wait below, which already answers null.
 *
 * @param themeId - Theme that selected nothing. / 対象テーマ
 * @param nowMs - Observation time used to judge expiring waits. / 観測時刻
 * @returns The number of parked candidates, or null to continue the stall judgement. / 全候補待機なら件数、それ以外は null
 */
export async function readAllCandidatesWaiting(
  themeId: number,
  nowMs: number,
): Promise<number | null> {
  try {
    // Under the global switch selection ends for a reason other than the parked waits.
    const settings = await prisma.userSettings.findFirst({
      select: { workflowDisabledGlobally: true },
    });
    if (settings?.workflowDisabledGlobally) return null;
    const candidates = await fetchSelectionCandidates(prisma, themeId, []);
    if (candidates.length === 0) return null;
    const ids = candidates.map((c) => c.id);
    const gate = await readParkedGate(prisma, themeId, ids, { now: () => new Date(nowMs) });
    const held = new Set(gate.held.map((r) => r.taskId));
    if (!ids.every((id) => held.has(id))) return null;
    // Task 1736 (d2): a plan waiting for a human is a human wait, not a quiet parked wait.
    if ((await readApprovalParkedTaskIds([...held])).size > 0) return null;
    // NOTE: An operator's exclusion is a decision already taken, not a wait on a person; counting it
    // reported a theme as stalled while its only candidate waited for a sibling PR (2026-12-21).
    const work = await readThemeWork(themeId, { ignoreExcluded: true });
    return work && work.pending === work.runnable ? ids.length : null;
  } catch (err) {
    log.warn({ err, themeId }, '[no-selection-watch] parked candidates unreadable — not exempting');
    return null;
  }
}
