/** 自動実行中の CI 修正を永続的に受け付け、通常候補との取得順を決める。 */
import type {
  Prisma,
  PrismaClient,
  WorkflowQueueItem,
} from '../../../../generated/prisma-postgres';
import { isDispatchHeldByRestartWait } from '../../../scheduling/auto-restart-merged-code/boundary/restart-hold-state';
import * as concurrency from '../auto-run-concurrency';
import {
  reservationMembers,
  writeThemeReservation,
} from '../parallel/theme-active-set-reservation';
import { isValidCompanionJson } from '../parallel/companion-json';
import {
  recoverLegacyAdmission,
  ReservationChanged,
  withReservationTransaction,
} from '../../repair-queue-acquire';
import {
  admissionOf,
  readQueueResult,
  withQueueResult,
  yieldOf,
  logRepairWaiting,
  replaceableReservation,
} from './ci-repair-handoff';
import { findResumeCandidate } from './ci-repair-resume-candidate';
import { NOT_RECORD_ONLY } from '../../record-only-causes';

export { ReservationChanged, withReservationTransaction } from '../../repair-queue-acquire';
type Tx = Prisma.TransactionClient;
export const CI_REPAIR_CAUSE = 'ci_repair';
export const CI_REPAIR_PRIORITY = 60;
const runningStatuses = ['running', 'waiting_approval'];
const activeStatuses = ['running', 'idle'];
const unavailableTasks = ['blocked', 'cancelled', 'canceled', 'canceling', 'failed'];

export async function readCapacity(tx: Tx, themeId: number) {
  if (typeof tx.themeAutoRun?.findMany !== 'function') return null;
  const db = tx as unknown as PrismaClient;
  const runs = await tx.themeAutoRun.findMany({
    where: { enabled: true, status: { in: activeStatuses } },
  });
  const run = runs.find((row) => row.themeId === themeId);
  if (!run || !isValidCompanionJson(run.companionTasksJson)) return null;
  const running = await tx.workflowQueueItem.findMany({
    where: { status: { in: runningStatuses } },
  });
  const members = reservationMembers(run);
  const global = new Set(
    runs.flatMap((row) => reservationMembers(row).map((member) => member.taskId)),
  );
  const local = new Set(members.map((member) => member.taskId));
  for (const item of running) {
    global.add(item.taskId);
    if (item.themeId === themeId) local.add(item.taskId);
  }
  const { limit } = await concurrency.resolveAutoRunMaxConcurrency(db);
  const { effective } = (await concurrency.resolveAutoRunMaxConcurrencyPerTheme?.(db)) ?? {
    effective: 1,
  };
  return { run, running, members, global, local, limit, effective };
}

export type Capacity = NonNullable<Awaited<ReturnType<typeof readCapacity>>>;

export function hasCapacity(capacity: Capacity, taskId: number): boolean {
  return (
    (capacity.global.has(taskId) || capacity.global.size < capacity.limit) &&
    (capacity.local.has(taskId) || capacity.local.size < capacity.effective)
  );
}

export async function reserveSlot(tx: Tx, capacity: Capacity, taskId: number, replacing?: number) {
  if (capacity.members.some((member) => member.taskId === taskId) && replacing == null) return;
  const members = capacity.members.filter(
    (member) => member.taskId !== replacing && member.taskId !== taskId,
  );
  const entry = { taskId, since: Date.now() };
  const next =
    capacity.members[0]?.taskId === replacing ? [entry, ...members] : [...members, entry];
  if (!(await writeThemeReservation(tx, capacity.run, next))) throw new ReservationChanged();
}

/** Queued repairs with a current transition and a dispatchable task. */
export async function pendingRepairs(tx: Tx, themeId?: number): Promise<WorkflowQueueItem[]> {
  if (typeof tx.workflowQueueItem?.findMany !== 'function') return [];
  const items = await tx.workflowQueueItem.findMany({
    where: {
      themeId,
      status: 'queued',
      OR: [{ result: { contains: '"ciRepairAdmission"' } }, { priority: CI_REPAIR_PRIORITY }],
    },
    orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
  });
  if (!items.some((item) => item.themeId != null && item.orchestraSessionId == null)) return [];
  if ((await tx.userSettings.findFirst())?.workflowDisabledGlobally) return [];
  const out: WorkflowQueueItem[] = [];
  for (const item of items) {
    if (item.themeId == null || item.orchestraSessionId != null) continue;
    const admission = admissionOf(item);
    const run = await tx.themeAutoRun.findFirst({ where: { themeId: item.themeId } });
    if (!run?.enabled || !activeStatuses.includes(run.status)) continue;
    const task = await tx.task.findUnique({ where: { id: item.taskId } });
    if (
      !task ||
      task.themeId !== item.themeId ||
      task.status !== 'in-progress' ||
      task.haltReason ||
      task.workflowDisabled ||
      task.autoRunExcluded
    )
      continue;
    const transition = await tx.workflowTransition.findFirst({
      where: { taskId: item.taskId, ...(admission ? { cause: CI_REPAIR_CAUSE } : NOT_RECORD_ONLY) },
      orderBy: { id: 'desc' },
    });
    if (transition?.cause !== CI_REPAIR_CAUSE) continue;
    if (admission?.state !== 'active' && task.workflowStatus !== transition.toStatus) continue;
    const { dependenciesReady } = await import('../../queue-dequeue-candidate');
    if (!(await dependenciesReady(tx, item, task.parentId))) continue;
    if (admission) {
      if (
        transition.id === admission.transitionId &&
        readQueueResult(transition.metadata).attempt === admission.attempt
      )
        out.push(item);
    } else if (!readQueueResult(item.result).ciRepairAdmission) {
      const recovered = await recoverLegacyAdmission(tx, item, transition, runningStatuses);
      if (recovered) out.push(recovered);
    }
  }
  return out;
}

/** 修正の試行をタスクの復帰、遷移、キュー行と一緒に確定する。 */
export async function enqueueAutoRunCiRepair(
  db: PrismaClient,
  taskId: number,
  themeId: number,
  phase: string,
  attempt: number,
  metadata: Record<string, unknown>,
): Promise<'legacy' | 'queued' | 'stopped'> {
  if (typeof db.$transaction !== 'function') return 'legacy';
  return withReservationTransaction(db, async (tx) => {
    const run = await tx.themeAutoRun.findFirst({ where: { themeId } });
    if (run?.status === 'stopping') return 'stopped';
    if (!run?.enabled) return 'legacy';
    if (!activeStatuses.includes(run.status) && !run.status.startsWith('paused')) return 'stopped';
    const task = await tx.task.findUnique({ where: { id: taskId } });
    if (
      !task ||
      task.themeId !== themeId ||
      task.haltReason ||
      task.workflowDisabled ||
      unavailableTasks.includes(task.status)
    )
      return 'stopped';
    if (task.autoRunExcluded) return 'legacy';
    const prior = await tx.workflowTransition.findFirst({
      where: { taskId, cause: CI_REPAIR_CAUSE },
      orderBy: { id: 'desc' },
    });
    if (prior && Number(readQueueResult(prior.metadata).attempt) >= attempt) return 'queued';
    const current = await tx.workflowQueueItem.findFirst({
      where: { taskId, orchestraSessionId: null, status: { in: ['queued', ...runningStatuses] } },
    });
    if (current && current.currentPhase !== 'ci_wait' && current.status !== 'queued')
      return 'stopped';
    const changed = await tx.task.updateMany({
      where: {
        id: taskId,
        status: task.status,
        workflowStatus: task.workflowStatus,
        haltReason: null,
        workflowDisabled: false,
      },
      data: { status: 'in-progress', workflowStatus: phase },
    });
    if (changed.count !== 1) throw new ReservationChanged();
    const transition = await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: task.workflowStatus,
        toStatus: phase,
        actor: 'system',
        cause: CI_REPAIR_CAUSE,
        phase: 'verify',
        metadata: JSON.stringify(metadata),
      },
    });
    const data = {
      themeId,
      taskId,
      status: 'queued',
      currentPhase: phase,
      startedAt: null,
      priority: CI_REPAIR_PRIORITY,
      result: withQueueResult(current ?? { result: null }, {
        ciRepairAdmission: { transitionId: transition.id, attempt, state: 'pending' },
      }),
    };
    if (current) {
      const alreadyRunning = current.status === 'running' && current.currentPhase === 'ci_wait';
      const updated = await tx.workflowQueueItem.updateMany({
        where: { id: current.id, status: current.status, startedAt: current.startedAt },
        // When red arrives before hand-back, the existing runner still owns the slot.
        data: alreadyRunning
          ? {
              result: withQueueResult(current, {
                ciRepairAdmission: { transitionId: transition.id, attempt, state: 'active' },
              }),
            }
          : data,
      });
      if (updated.count !== 1) throw new ReservationChanged();
    } else await tx.workflowQueueItem.create({ data });
    return 'queued';
  });
}

/** 通常選定の予約も CI 修正と同じトランザクションと条件付き更新を使う。 */
export async function reserveNormalSelection(
  db: PrismaClient,
  themeId: number,
  taskId: number,
  companion: boolean,
) {
  return withReservationTransaction(db, async (tx) => {
    if (
      isDispatchHeldByRestartWait() ||
      (await pendingRepairs(tx, themeId)).length ||
      (await findResumeCandidate(tx, themeId))
    )
      return false;
    const capacity = await readCapacity(tx, themeId);
    if (!capacity || capacity.run.status !== 'running' || !hasCapacity(capacity, taskId))
      return false;
    if (companion !== capacity.members.length > 0) return false;
    await reserveSlot(tx, capacity, taskId);
    return true;
  });
}

/** 満枠で待つ A に、所有付きで停止可能な境界を持つ B を割り当てる。 */
export async function requestRepairBoundary(tx: Tx, repair: WorkflowQueueItem, capacity: Capacity) {
  const admission = admissionOf(repair)!;
  if (hasCapacity(capacity, repair.taskId) || replaceableReservation(capacity, repair.taskId))
    return null;
  const members = new Set(capacity.members.map((member) => member.taskId));
  const victim = capacity.running
    .filter(
      (item) =>
        item.themeId === repair.themeId &&
        item.status === 'running' &&
        item.startedAt &&
        item.taskId !== repair.taskId &&
        members.has(item.taskId) &&
        item.currentPhase !== 'ci_wait' &&
        !admissionOf(item) &&
        !yieldOf(item),
    )
    .sort((a, b) => b.startedAt!.getTime() - a.startedAt!.getTime() || b.id - a.id)[0];
  const event = victim ? 'ci_repair.waiting_for_boundary' : 'theme.ci_repair_waiting_global_slot';
  const waitReasons = admission.waitReasons ?? [];
  if (admission.victimItemId !== victim?.id || !waitReasons.includes(event)) {
    const updated = await tx.workflowQueueItem.updateMany({
      where: { id: repair.id, status: 'queued', result: repair.result },
      data: {
        result: withQueueResult(repair, {
          ciRepairAdmission: {
            ...admission,
            victimItemId: victim?.id,
            requestedAt: admission.requestedAt ?? new Date().toISOString(),
            waitReasons: [...new Set([...waitReasons, event])],
          },
        }),
      },
    });
    if (updated.count !== 1) throw new ReservationChanged();
  }
  return waitReasons.includes(event) ? null : ({ event, victim } as const);
}

export async function checkThemeRepairBeforeSelection(
  db: PrismaClient,
  themeId: number,
): Promise<boolean> {
  if (typeof db.$transaction !== 'function' || isDispatchHeldByRestartWait()) return false;
  const decision = await withReservationTransaction(db, async (tx) => {
    const [repair] = await pendingRepairs(tx, themeId);
    if (!repair) return null;
    const capacity = await readCapacity(tx, themeId);
    const waiting = capacity ? await requestRepairBoundary(tx, repair, capacity) : null;
    return { repair, waiting };
  });
  if (decision?.waiting) logRepairWaiting(decision.repair, decision.waiting);
  return decision !== null;
}
