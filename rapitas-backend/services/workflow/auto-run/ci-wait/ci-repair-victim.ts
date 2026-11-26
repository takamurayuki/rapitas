/**
 * ci-repair-victim
 *
 * The preemption half of red-CI repair admission (task 1554): picks the
 * theme's newest running task that is not itself a repair and is not already
 * yielding, asks it to yield at its next phase boundary, and stops its agent
 * (never reverting) once the wait ceiling passes. Never touches another theme.
 * Split out of ci-repair-admission for the file-size limit.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { logCycleEvent } from '../../../observability';
import { model } from '../parallel/theme-active-set';
import { isRepairItem } from './ci-repair-dequeue-gate';
import {
  CI_REPAIR_PREEMPT_WAIT_MS,
  getPreemptMark,
  isYieldingForRepair,
  setPreemptMark,
  updatePreemptState,
} from './ci-repair-preempt-state';

/** Why the repair cannot start yet. */
export type PreemptReason = 'theme_cap' | 'global_slot';

/** Queue-item fields the victim choice reads. */
export interface ActiveItem {
  id: number;
  taskId: number;
  status: string;
  queuedAt: Date;
}

/** Everything one preemption decision needs. */
export interface PreemptContext {
  themeId: number;
  repair: ActiveItem;
  reason: PreemptReason;
  members: number[];
  companions: Array<{ taskId: number; since: number }>;
  items: ActiveItem[];
  activeTasks: ReadonlySet<number>;
  repairTaskIds: ReadonlySet<number>;
  now: number;
  stopTaskAgents: (taskId: number) => Promise<unknown>;
  notifyPreempted: (themeId: number, taskId: number, repairTaskId: number) => Promise<void>;
}

/** Tenure origin of a running-set member (head: lastRunAt, companion: since). */
async function memberSince(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  companions: Array<{ taskId: number; since: number }>,
): Promise<number> {
  const c = companions.find((x) => x.taskId === taskId);
  if (c) return c.since;
  const row = (await model(prisma)
    .findFirst?.({ where: { themeId } })
    .catch(() => null)) as { lastRunAt?: Date | string | null } | null;
  return row?.lastRunAt ? new Date(row.lastRunAt).getTime() : 0;
}

/**
 * Ask the theme's newest running task to yield to the repair, or stop it once
 * the ceiling passes.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param ctx - Decision inputs / 判断材料
 * @returns false when no task of this theme can yield / 譲れるタスクが無ければ false
 */
export async function requestYieldForRepair(
  prisma: PrismaClient,
  ctx: PreemptContext,
): Promise<boolean> {
  const { themeId, repair, items } = ctx;
  const running = new Set(items.filter((i) => i.status === 'running').map((i) => i.taskId));
  const victims: Array<{ taskId: number; since: number }> = [];
  for (const taskId of ctx.members) {
    if (taskId === repair.taskId || ctx.repairTaskIds.has(taskId) || !running.has(taskId)) continue;
    if (isYieldingForRepair(taskId, ctx.activeTasks)) continue;
    const own = items.find((i) => i.taskId === taskId && i.status === 'running');
    if (own && (await isRepairItem(prisma, own))) continue;
    victims.push({ taskId, since: await memberSince(prisma, themeId, taskId, ctx.companions) });
  }
  if (victims.length === 0) return false;
  const victim = victims.reduce((a, b) => (b.since > a.since ? b : a));
  const mark = getPreemptMark(victim.taskId);
  if (!mark) {
    setPreemptMark(victim.taskId, {
      repairTaskId: repair.taskId,
      themeId,
      requestedAt: ctx.now,
      state: 'requested',
    });
    logCycleEvent('theme.ci_repair_preempt_requested', {
      theme: themeId,
      task: victim.taskId,
      repairTask: repair.taskId,
      reason: ctx.reason,
      msg: 'asked the newest running task to yield at its next phase boundary',
    });
    await ctx.notifyPreempted(themeId, victim.taskId, repair.taskId).catch(() => {});
  } else if (
    mark.state === 'requested' &&
    ctx.now - mark.requestedAt >= CI_REPAIR_PREEMPT_WAIT_MS
  ) {
    // Mark first: the stopped item's resolution must see `forced` to requeue it.
    updatePreemptState(victim.taskId, 'forced');
    logCycleEvent('task.preempted_for_ci_repair', {
      theme: themeId,
      task: victim.taskId,
      via: 'ceiling',
      repairTask: repair.taskId,
      reason: ctx.reason,
      msg: 'wait ceiling passed — agent stopped without revert so the repair runs first',
    });
    await ctx.stopTaskAgents(victim.taskId).catch(() => {});
  }
  return true;
}
