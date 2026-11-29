/** CI 修正への枠移譲と、再開に必要な作業場所の記録。 */
import type { Prisma, WorkflowQueueItem } from '../../../../generated/prisma-postgres';
import { logCycleEvent } from '../../../observability';
import { isRestartWaitActive } from '../../../scheduling/auto-restart-merged-code/restart-wait';
import type { ItemClaim } from '../../workflow-runner.types';
import {
  hasCapacity,
  pendingRepairs,
  readCapacity,
  requestRepairBoundary,
  ReservationChanged,
  reserveSlot,
  type Capacity,
} from './ci-repair-admission';
import {
  admissionOf,
  canResumeYield,
  findResumeCandidate,
  logRepairWaiting,
  replaceableReservation,
  readDedicatedWorktree,
  readQueueResult,
  withQueueResult,
  yieldOf,
} from './ci-repair-handoff';

type Tx = Prisma.TransactionClient;

type Parked = { repair: WorkflowQueueItem; victim: WorkflowQueueItem; phase: string };

export function logRepairParked({ repair, victim, phase }: Parked): void {
  logCycleEvent('task.preempted_for_ci_repair', {
    theme: repair.themeId ?? undefined,
    task: victim.taskId,
    repairItemId: repair.id,
    victimItemId: victim.id,
    phase,
  });
}

async function park(
  tx: Tx,
  repair: WorkflowQueueItem,
  victim: WorkflowQueueItem,
  phase: string,
  capacity: Capacity,
): Promise<Parked | null> {
  if (!capacity.members.some((member) => member.taskId === victim.taskId) || yieldOf(victim))
    return null;
  const task = await tx.task.findUnique({ where: { id: victim.taskId } });
  if (
    !task ||
    task.haltReason ||
    task.workflowDisabled ||
    !['todo', 'in-progress'].includes(task.status)
  )
    return null;
  const worktree = await readDedicatedWorktree(tx, victim.taskId);
  const admission = admissionOf(repair)!;
  const requestedAt = admission.requestedAt ?? new Date().toISOString();
  const updated = await tx.workflowQueueItem.updateMany({
    where: {
      id: victim.id,
      status: victim.status,
      startedAt: victim.startedAt,
      result: victim.result,
    },
    data: {
      status: 'queued',
      currentPhase: phase,
      startedAt: null,
      result: withQueueResult(victim, {
        ciRepairYield: {
          repairItemId: repair.id,
          victimItemId: victim.id,
          transitionId: admission.transitionId,
          requestedAt,
          state: 'parked',
          phase,
          worktree,
        },
      }),
    },
  });
  if (updated.count !== 1) throw new ReservationChanged();
  const paired = await tx.workflowQueueItem.updateMany({
    where: { id: repair.id, status: 'queued', result: repair.result },
    data: {
      result: withQueueResult(repair, {
        ciRepairAdmission: { ...admission, victimItemId: victim.id, requestedAt },
      }),
    },
  });
  if (paired.count !== 1) throw new ReservationChanged();
  await reserveSlot(tx, capacity, repair.taskId, victim.taskId);
  return { repair, victim, phase };
}

/** Runner が前フェーズを保存して次を開始する前に、現在の取得だけを保留する。 */
export async function parkAtPhaseBoundary(tx: Tx, claim: ItemClaim, taskId: number, phase: string) {
  if (isRestartWaitActive() || ['verify_done', 'completed', 'awaiting_question'].includes(phase))
    return null;
  const victim = await tx.workflowQueueItem.findUnique({ where: { id: claim.itemId } });
  if (
    !victim ||
    victim.themeId == null ||
    victim.taskId !== taskId ||
    victim.status !== 'running' ||
    !victim.startedAt ||
    victim.startedAt.getTime() !== claim.claimedAt?.getTime()
  )
    return null;
  if (admissionOf(victim) || yieldOf(victim)) return null;
  const [repair] = await pendingRepairs(tx, victim.themeId);
  if (!repair) return null;
  const capacity = await readCapacity(tx, victim.themeId);
  if (!capacity || hasCapacity(capacity, repair.taskId)) return null;
  const request = await requestRepairBoundary(tx, repair, capacity);
  const current = await tx.workflowQueueItem.findUnique({ where: { id: repair.id } });
  if (!current || admissionOf(current)?.victimItemId !== victim.id)
    return { repair, request, parked: null };
  return { repair, request, parked: await park(tx, current, victim, phase, capacity) };
}

export function reportPhaseBoundary(
  outcome: Awaited<ReturnType<typeof parkAtPhaseBoundary>>,
  phase: string,
): void {
  if (outcome?.request) logRepairWaiting(outcome.repair, outcome.request, phase);
  if (outcome?.parked) logRepairParked(outcome.parked);
}

/** タイムアウト等で既存処理が queued にした B だけを、再取得の前に保留する。 */
export async function parkRetryAtAcquisition(
  tx: Tx,
  repair: WorkflowQueueItem,
  capacity: Capacity,
) {
  const entry = admissionOf(repair)!;
  const queued = await tx.workflowQueueItem.findMany({
    where: {
      themeId: repair.themeId,
      status: 'queued',
      taskId: { in: capacity.members.map((m) => m.taskId) },
    },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  });
  const victim = queued.find(
    (item) =>
      item.id === entry.victimItemId ||
      (item.taskId !== repair.taskId &&
        (item.retryCount > 0 || item.errorMessage != null) &&
        !admissionOf(item)),
  );
  if (!victim || victim.taskId === repair.taskId) return null;
  const result = readQueueResult(victim.result);
  const task = await tx.task.findUnique({
    where: { id: victim.taskId },
    select: { workflowStatus: true },
  });
  const phase =
    typeof result.ciRepairBoundaryPhase === 'string'
      ? result.ciRepairBoundaryPhase
      : task?.workflowStatus;
  if (phase == null || phase !== task?.workflowStatus) return null;
  return park(tx, repair, victim, phase, capacity);
}

type Acquisition = {
  result: string | null;
  repair?: WorkflowQueueItem;
  parked?: Parked;
  wait?: {
    repair: WorkflowQueueItem;
    decision: NonNullable<Awaited<ReturnType<typeof requestRepairBoundary>>>;
  };
};

/** キューと直行の共通入口。境界を手放せるまで通常候補を先行させない。 */
export async function prepareRepairAcquisition(
  tx: Tx,
  item: Pick<WorkflowQueueItem, 'id' | 'taskId' | 'themeId' | 'result'>,
  maxConcurrency: number,
  direct = false,
): Promise<{ allowed: boolean; changes: Acquisition }> {
  const deny = { allowed: false, changes: { result: item.result } };
  const plain = { allowed: true, changes: { result: item.result } };
  const ownYield = yieldOf(item);
  const stored = readQueueResult(item.result);
  if (stored.ciRepairYield && !ownYield) return deny;
  const continuation = stored.ciRepairContinuation;
  const repairs = await pendingRepairs(tx);
  const selected = repairs.find((repair) => repair.themeId === item.themeId);
  const ownAdmission = admissionOf(selected?.id === item.id ? selected : item);
  if (stored.ciRepairAdmission && !ownAdmission) return deny;
  if (ownAdmission && selected?.id !== item.id) return deny;
  const special = !!(ownAdmission || ownYield || continuation);
  if (direct && (special || selected)) return deny;
  if (selected && selected.id !== item.id) return deny;

  // 枠を譲り受けた A のため、別テーマも最後の全体枠を取り直せない。
  for (const repair of repairs) {
    if (repair.id === item.id || repair.themeId === item.themeId) continue;
    const admission = admissionOf(repair)!;
    if (admission.victimItemId == null) continue;
    const victim = await tx.workflowQueueItem.findUnique({ where: { id: admission.victimItemId } });
    if (victim && yieldOf(victim)?.repairItemId === repair.id && repair.themeId != null) {
      const capacity = await readCapacity(tx, repair.themeId);
      if (
        capacity &&
        hasCapacity(capacity, repair.taskId) &&
        capacity.global.size >= capacity.limit
      )
        return deny;
    }
  }
  if (item.themeId == null || typeof tx.workflowQueueItem.findMany !== 'function')
    return special ? deny : plain;
  const resumed = await findResumeCandidate(tx, item.themeId);
  if (resumed && resumed.id !== item.id && !ownAdmission) return deny;
  const capacity = await readCapacity(tx, item.themeId);
  if (!capacity) return special ? deny : plain;
  if (!special) {
    if (capacity.run.status !== 'running') return plain;
    if (!hasCapacity(capacity, item.taskId)) return deny;
    if (!direct) await reserveSlot(tx, capacity, item.taskId);
    return plain;
  }
  const count = await tx.workflowQueueItem.count({ where: { status: 'running' } });
  if (count >= maxConcurrency) return deny;
  if (ownAdmission) {
    let parked: Parked | null = null;
    if (!hasCapacity(capacity, item.taskId)) {
      const replaceable = replaceableReservation(capacity, item.taskId);
      if (replaceable) {
        parked = await parkRetryAtAcquisition(tx, selected!, capacity);
        if (!parked) await reserveSlot(tx, capacity, item.taskId, replaceable.taskId);
      } else {
        const decision = await requestRepairBoundary(tx, selected!, capacity);
        return decision
          ? { allowed: false, changes: { ...deny.changes, wait: { repair: selected!, decision } } }
          : deny;
      }
    } else {
      await reserveSlot(tx, capacity, item.taskId);
    }
    const current = parked
      ? await tx.workflowQueueItem.findUniqueOrThrow({ where: { id: item.id } })
      : selected!;
    const now = admissionOf(current)!;
    const previousVictim =
      now.victimItemId == null
        ? null
        : await tx.workflowQueueItem.findUnique({ where: { id: now.victimItemId } });
    const victimItemId =
      previousVictim && yieldOf(previousVictim)?.repairItemId === item.id
        ? previousVictim.id
        : undefined;
    return {
      allowed: true,
      changes: {
        result: withQueueResult(current, {
          ciRepairAdmission: { ...now, state: 'active', victimItemId },
        }),
        ...(ownAdmission.state === 'pending' ? { repair: current } : {}),
        ...(parked ? { parked } : {}),
      },
    };
  }
  if (!hasCapacity(capacity, item.taskId) || (ownYield && !(await canResumeYield(tx, ownYield))))
    return deny;
  await reserveSlot(tx, capacity, item.taskId);
  return ownYield
    ? {
        allowed: true,
        changes: {
          result: withQueueResult(item, { ciRepairYield: { ...ownYield, state: 'resuming' } }),
        },
      }
    : plain;
}

export function logRepairAcquisition(changes: Acquisition): void {
  if (changes.wait) {
    const { repair, decision } = changes.wait;
    logRepairWaiting(repair, decision);
  }
  if (changes.parked) logRepairParked(changes.parked);
  if (changes.repair) {
    const repair = changes.repair;
    logCycleEvent('theme.ci_repair_admitted', {
      theme: repair.themeId ?? undefined,
      task: repair.taskId,
      repairItemId: repair.id,
      victimItemId: admissionOf(changes)?.victimItemId,
      phase: repair.currentPhase,
    });
  }
}
