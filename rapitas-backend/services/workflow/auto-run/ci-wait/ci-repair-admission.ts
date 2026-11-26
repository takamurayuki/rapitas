/**
 * ci-repair-admission
 *
 * Per-tick admission of red-CI repairs (task 1554). A task released while its
 * PR waited for CI is outside the theme's running set; when ci-self-repair
 * re-enqueues it (priority 60) this module brings it back into the set ahead
 * of the theme's next selection. With a free global slot the repair runs in
 * parallel; without one, the theme's newest running task is asked to yield at
 * its next phase boundary, and is stopped (never reverted) once the wait
 * ceiling passes. Marks are cleared, and the yielded task resumes, once the
 * repair item is no longer active.
 * Not responsible for parking the item (ci-repair-preempt-park) nor for the
 * repair itself (ci-self-repair).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { logCycleEvent } from '../../../observability';
import { CI_REPAIR_CAUSE } from '../../ci-self-repair';
import {
  resolveAutoRunMaxConcurrency,
  resolveAutoRunMaxConcurrencyPerTheme,
} from '../auto-run-concurrency';
import {
  activeTaskIds,
  addCompanion,
  casUpdate,
  loadThemeActiveSet,
  model,
} from '../parallel/theme-active-set';
import {
  CI_REPAIR_PREEMPT_WAIT_MS,
  clearPreemptMark,
  getPreemptMark,
  listPreemptMarks,
  setPreemptMark,
  updatePreemptState,
} from './ci-repair-preempt-state';

/** A repair item queued at most this long before its ci_repair transition still counts. */
const TRANSITION_SKEW_MS = 5_000;

/** Injectable collaborators (tests replace the side effects). */
export interface AdmissionDeps {
  now: () => number;
  stopTaskAgents: (taskId: number) => Promise<unknown>;
  notifyPreempted: (themeId: number, taskId: number, repairTaskId: number) => Promise<void>;
  globalLimit: (prisma: PrismaClient) => Promise<number>;
  themeLimit: (prisma: PrismaClient) => Promise<number>;
}

const defaultDeps: AdmissionDeps = {
  now: () => Date.now(),
  stopTaskAgents: async (taskId) => {
    const { stopTaskTreeAgents } = await import('../../../agents/stop-task-agents');
    return stopTaskTreeAgents(taskId);
  },
  notifyPreempted: async (themeId, taskId, repairTaskId) => {
    const { notifyCiRepairPreempted } = await import('./ci-wait-notifications');
    await notifyCiRepairPreempted(themeId, taskId, repairTaskId);
  },
  globalLimit: async (prisma) => (await resolveAutoRunMaxConcurrency(prisma)).limit,
  themeLimit: async (prisma) => (await resolveAutoRunMaxConcurrencyPerTheme(prisma)).effective,
};

type ActiveItem = { id: number; taskId: number; status: string; queuedAt: Date };

// Repairs whose "waiting for another theme's slot" was already logged.
const waitingLogged = new Set<number>();

/**
 * Whether an active item is a red-CI repair: it was queued at/after the task's
 * latest ci_repair transition (later file-save transitions do not hide it).
 */
async function isRepairItem(prisma: PrismaClient, item: ActiveItem): Promise<boolean> {
  const t = await prisma.workflowTransition.findFirst({
    where: { taskId: item.taskId, cause: CI_REPAIR_CAUSE },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (!t?.createdAt) return false;
  return new Date(item.queuedAt).getTime() >= new Date(t.createdAt).getTime() - TRANSITION_SKEW_MS;
}

/** Put the repair task into the running set (head when empty, else companion). */
async function admit(
  prisma: PrismaClient,
  themeId: number,
  taskId: number,
  now: number,
): Promise<boolean> {
  const set = await loadThemeActiveSet(prisma, themeId);
  if (activeTaskIds(set).includes(taskId)) return true;
  if (set.headTaskId == null) {
    return casUpdate(
      prisma,
      { themeId, status: 'running', currentTaskId: null, companionTasksJson: set.raw },
      { currentTaskId: taskId, lastRunAt: new Date(now) },
    );
  }
  return addCompanion(prisma, themeId, taskId, now);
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
  const m = model(prisma);
  const row = (await m.findFirst?.({ where: { themeId } }).catch(() => null)) as {
    lastRunAt?: Date | string | null;
  } | null;
  return row?.lastRunAt ? new Date(row.lastRunAt).getTime() : 0;
}

/**
 * Admit red-CI repairs of a theme for one scheduler tick. Never throws.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @param deps - Collaborators (tests) / 依存（テスト用）
 */
export async function admitCiRepairs(
  prisma: PrismaClient,
  themeId: number,
  deps: Partial<AdmissionDeps> = {},
): Promise<void> {
  const d = { ...defaultDeps, ...deps };
  const set = await loadThemeActiveSet(prisma, themeId);
  if (!set.readable) return;
  const now = d.now();
  const items = (await prisma.workflowQueueItem.findMany({
    where: { themeId, status: { in: ['queued', 'running'] } },
    select: { id: true, taskId: true, status: true, queuedAt: true },
  })) as ActiveItem[];
  const activeTasks = new Set(items.map((i) => i.taskId));
  const runningTasks = new Set(items.filter((i) => i.status === 'running').map((i) => i.taskId));

  // Resume: the repair this task yielded to is no longer active.
  for (const [taskId, mark] of listPreemptMarks(themeId)) {
    const repairGone = !activeTasks.has(mark.repairTaskId);
    const staleRequest = mark.state === 'requested' && !runningTasks.has(taskId);
    if (!repairGone && !staleRequest) continue;
    clearPreemptMark(taskId);
    if (mark.state !== 'requested') {
      logCycleEvent('task.resumed_after_ci_repair', {
        theme: themeId,
        task: taskId,
        repairTask: mark.repairTaskId,
        msg: 'CI repair finished — yielded task resumes from its saved phase',
      });
    }
  }

  const members = activeTaskIds(set);
  const repairs: ActiveItem[] = [];
  for (const item of items) {
    if (!members.includes(item.taskId) && (await isRepairItem(prisma, item))) repairs.push(item);
  }
  if (repairs.length === 0) return;

  const globalLimit = await d.globalLimit(prisma);
  const themeLimit = await d.themeLimit(prisma);
  for (const repair of repairs) {
    const running = await prisma.workflowQueueItem.count({ where: { status: 'running' } });
    if (repair.status === 'running' || running < globalLimit) {
      const size = activeTaskIds(await loadThemeActiveSet(prisma, themeId)).length;
      if (!(await admit(prisma, themeId, repair.taskId, now))) continue;
      waitingLogged.delete(repair.id);
      const yielded = listPreemptMarks(themeId).filter(([, m]) => m.repairTaskId === repair.taskId);
      // A request nobody acted on is moot once the repair has a slot of its own.
      for (const [taskId, m] of yielded) if (m.state === 'requested') clearPreemptMark(taskId);
      logCycleEvent('theme.ci_repair_admitted', {
        theme: themeId,
        task: repair.taskId,
        mode: yielded.some(([, m]) => m.state !== 'requested') ? 'after_preempt' : 'parallel',
        overThemeCap: size >= themeLimit,
        msg: 'red-CI repair joined the running set ahead of the next selection',
      });
      continue;
    }
    // No global slot. Yield the theme's newest running task (not another repair).
    const repairTaskIds = new Set(repairs.map((r) => r.taskId));
    const victims: Array<{ taskId: number; since: number }> = [];
    for (const taskId of members) {
      if (!runningTasks.has(taskId) || repairTaskIds.has(taskId)) continue;
      const own = items.find((i) => i.taskId === taskId && i.status === 'running');
      if (own && (await isRepairItem(prisma, own))) continue;
      victims.push({ taskId, since: await memberSince(prisma, themeId, taskId, set.companions) });
    }
    if (victims.length === 0) {
      if (!waitingLogged.has(repair.id)) {
        waitingLogged.add(repair.id);
        logCycleEvent('theme.ci_repair_waiting_global_slot', {
          theme: themeId,
          task: repair.taskId,
          msg: 'red-CI repair waits for another theme to free a global slot',
        });
      }
      continue;
    }
    const victim = victims.reduce((a, b) => (b.since > a.since ? b : a));
    const mark = getPreemptMark(victim.taskId);
    if (!mark) {
      setPreemptMark(victim.taskId, {
        repairTaskId: repair.taskId,
        themeId,
        requestedAt: now,
        state: 'requested',
      });
      logCycleEvent('theme.ci_repair_preempt_requested', {
        theme: themeId,
        task: victim.taskId,
        repairTask: repair.taskId,
        msg: 'asked the newest running task to yield at its next phase boundary',
      });
      await d.notifyPreempted(themeId, victim.taskId, repair.taskId).catch(() => {});
    } else if (mark.state === 'requested' && now - mark.requestedAt >= CI_REPAIR_PREEMPT_WAIT_MS) {
      // Mark first: the stopped item's resolution must see `forced` to requeue it.
      updatePreemptState(victim.taskId, 'forced');
      logCycleEvent('task.preempted_for_ci_repair', {
        theme: themeId,
        task: victim.taskId,
        via: 'ceiling',
        repairTask: repair.taskId,
        msg: 'wait ceiling passed — agent stopped without revert so the repair runs first',
      });
      await d.stopTaskAgents(victim.taskId).catch(() => {});
    }
  }
}

/** Test helper: forget which repairs already logged their global-slot wait. */
export function __resetAdmissionLogForTests(): void {
  waitingLogged.clear();
}
