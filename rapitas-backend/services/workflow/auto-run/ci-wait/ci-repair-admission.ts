/**
 * ci-repair-admission
 *
 * Per-tick admission of red-CI repairs (task 1554). A task released while its
 * PR waited for CI is outside the theme's running set; when ci-self-repair
 * re-enqueues it (priority 60) this module reserves a theme slot for it — the
 * dequeue gate (ci-repair-dequeue-gate) lets a repair through only once it
 * holds that reservation — ahead of the theme's next selection. Both caps hold:
 * the reservation is made only while the theme has room, and when either the
 * theme or the global cap is full the theme's newest running task is asked to
 * yield at its next phase boundary (ci-repair-victim); nothing is force-stopped. Marks are cleared, and the yielded task resumes,
 * once the repair item is no longer active.
 * Not responsible for parking the item (ci-repair-preempt-park) nor for the
 * repair itself (ci-self-repair).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { logCycleEvent } from '../../../observability';
import {
  resolveAutoRunMaxConcurrency,
  resolveAutoRunMaxConcurrencyPerTheme,
} from '../auto-run-concurrency';
import {
  activeTaskIds,
  addCompanion,
  casUpdate,
  loadThemeActiveSet,
} from '../parallel/theme-active-set';
import { reserveThemeSlot } from '../parallel/theme-slot-reservation';
import { isRepairItem, isRepairPastImplementer } from './ci-repair-dequeue-gate';
import { clearPreemptMark, isYieldingForRepair, listPreemptMarks } from './ci-repair-preempt-state';
import { requestYieldForRepair, type ActiveItem } from './ci-repair-victim';

/** Injectable collaborators (tests replace the side effects). */
export interface AdmissionDeps {
  now: () => number;
  notifyPreempted: (themeId: number, taskId: number, repairTaskId: number) => Promise<void>;
  globalLimit: (prisma: PrismaClient) => Promise<number>;
  themeLimit: (prisma: PrismaClient) => Promise<number>;
}

const defaultDeps: AdmissionDeps = {
  now: () => Date.now(),
  notifyPreempted: async (themeId, taskId, repairTaskId) => {
    const { notifyCiRepairPreempted } = await import('./ci-wait-notifications');
    await notifyCiRepairPreempted(themeId, taskId, repairTaskId);
  },
  globalLimit: async (prisma) => (await resolveAutoRunMaxConcurrency(prisma)).limit,
  themeLimit: async (prisma) => (await resolveAutoRunMaxConcurrencyPerTheme(prisma)).effective,
};

// Repair items whose admission / global-slot wait was already logged (one line each).
const admittedLogged = new Set<number>();
const waitingLogged = new Set<number>();
// Yielded tasks whose parked notification went out (one per task and repair item).
const parkedNotified = new Set<string>();

/** Reserve a theme slot for the repair task (head when empty, else companion). */
async function reserve(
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

/** Clear marks whose repair is over. */
function releaseFinishedMarks(
  themeId: number,
  activeTasks: ReadonlySet<number>,
  runningTasks: ReadonlySet<number>,
  items: ActiveItem[],
): void {
  for (const [taskId, mark] of listPreemptMarks(themeId)) {
    const repairGone = !activeTasks.has(mark.repairTaskId);
    // The repair's implementer is over: the yielded task resumes without waiting for the re-verify.
    const repairItems = items.filter((i) => i.taskId === mark.repairTaskId);
    const pastImplementer = repairItems.length > 0 && repairItems.every(isRepairPastImplementer);
    const done =
      mark.state === 'requested'
        ? repairGone || !runningTasks.has(taskId)
        : repairGone || pastImplementer;
    if (!done) continue;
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
}

/**
 * Admit red-CI repairs of a theme for one scheduler tick. Never throws on its
 * own logic; the caller also guards it.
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
  const initial = await loadThemeActiveSet(prisma, themeId);
  if (!initial.readable) return;
  const now = d.now();
  const items = (await prisma.workflowQueueItem.findMany({
    where: { themeId, status: { in: ['queued', 'running'] } },
    select: {
      id: true,
      taskId: true,
      status: true,
      queuedAt: true,
      currentPhase: true,
      result: true,
    },
  })) as ActiveItem[];
  const activeTasks = new Set(items.map((i) => i.taskId));
  const runningTasks = new Set(items.filter((i) => i.status === 'running').map((i) => i.taskId));
  releaseFinishedMarks(themeId, activeTasks, runningTasks, items);
  // NOTE: notify when the yield is CONFIRMED (parked), not when it is merely requested.
  for (const [taskId, mark] of listPreemptMarks(themeId)) {
    const key = `${taskId}:${mark.repairItemId ?? mark.repairTaskId}`;
    if (mark.state !== 'parked' || parkedNotified.has(key)) continue;
    parkedNotified.add(key);
    await d.notifyPreempted(themeId, taskId, mark.repairTaskId).catch(() => {});
  }

  // A repair is evaluated while it is queued (reserved or not — the reservation
  // can lose the global slot to another theme), or while it runs unreserved.
  const initialMembers = activeTaskIds(initial);
  const repairs: ActiveItem[] = [];
  for (const item of items) {
    const candidate = item.status === 'queued' || !initialMembers.includes(item.taskId);
    if (candidate && (await isRepairItem(prisma, item))) repairs.push(item);
  }
  if (repairs.length === 0) return;
  const repairTaskIds = new Set(repairs.map((r) => r.taskId));

  const globalLimit = await d.globalLimit(prisma);
  const themeLimit = await d.themeLimit(prisma);
  for (const repair of repairs) {
    const set = await loadThemeActiveSet(prisma, themeId);
    const members = activeTaskIds(set);
    const yielded = () =>
      listPreemptMarks(themeId).filter(([, m]) => m.repairTaskId === repair.taskId);
    const noteAdmitted = () => {
      if (admittedLogged.has(repair.id)) return;
      admittedLogged.add(repair.id);
      waitingLogged.delete(repair.id);
      // A request nobody acted on is moot once the repair has a slot of its own.
      const marks = yielded();
      for (const [taskId, m] of marks) if (m.state === 'requested') clearPreemptMark(taskId);
      logCycleEvent('theme.ci_repair_admitted', {
        theme: themeId,
        task: repair.taskId,
        mode: marks.some(([, m]) => m.state !== 'requested') ? 'after_preempt' : 'parallel',
        msg: 'red-CI repair holds a theme slot ahead of the next selection',
      });
    };
    if (repair.status === 'running') {
      // The runner already dispatched it; keep the theme tracking it.
      if (await reserve(prisma, themeId, repair.taskId, now)) noteAdmitted();
      continue;
    }
    const ctx = {
      themeId,
      repair,
      members,
      companions: set.companions,
      items,
      activeTasks,
      repairTaskIds,
      now,
    };
    // NOTE: task 1554 R2 — count and write against the same row state (CAS), so a
    // reservation that raced us cannot push the theme past its cap.
    const reserved = await reserveThemeSlot(
      prisma,
      themeId,
      repair.taskId,
      now,
      themeLimit,
      (id) => id === repair.taskId || !isYieldingForRepair(id, activeTasks),
    );
    if (reserved === 'full') {
      // Theme full: no reservation (the gate keeps it queued); the theme yields.
      await requestYieldForRepair(prisma, { ...ctx, reason: 'theme_cap' });
      continue;
    }
    if (reserved === 'failed') continue;
    const running = await prisma.workflowQueueItem.count({ where: { status: 'running' } });
    if (running < globalLimit) {
      noteAdmitted();
      continue;
    }
    const asked = await requestYieldForRepair(prisma, {
      ...ctx,
      members: activeTaskIds(await loadThemeActiveSet(prisma, themeId)),
      reason: 'global_slot',
    });
    if (!asked && !waitingLogged.has(repair.id)) {
      waitingLogged.add(repair.id);
      logCycleEvent('theme.ci_repair_waiting_global_slot', {
        theme: themeId,
        task: repair.taskId,
        msg: 'red-CI repair waits for another theme to free a global slot',
      });
    }
  }
}

/** Test helper: forget which repairs already logged their admission / wait. */
export function __resetAdmissionLogForTests(): void {
  admittedLogged.clear();
  waitingLogged.clear();
  parkedNotified.clear();
}
