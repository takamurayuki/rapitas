/**
 * approval-wait-status
 *
 * Marks the task-list rows whose plan waits for a human as `awaiting_approval`, whether or not
 * the task holds a theme slot and whatever the theme's run state is. Reads only, on the injected
 * client; it does not hand slots back or record holds.
 *
 * NOTE: 2026-12-09 task 1889 handed its slot back 8 seconds after plan_growth_hold, and its card
 * stayed blue because only current picks got a wait reason.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import {
  approvalWaitSince,
  FORBIDDEN_CHANGE_HOLD_CAUSE,
  GROWTH_HOLD_CAUSE,
} from '../workflow/approval-wait-since';
import { NOT_RECORD_ONLY } from '../workflow/record-only-causes';
import type { NextUpWaitReason } from './next-up-wait-reason';

/** Transition causes after which only a person moves a `plan_created` task on. */
const HUMAN_WAIT_CAUSES: ReadonlyArray<string> = [
  GROWTH_HOLD_CAUSE,
  FORBIDDEN_CHANGE_HOLD_CAUSE,
  'auto_approve_blocked_forbidden_change',
  'manual_plan_rejected',
];

/** The task-list row fields this module reads and writes. */
interface ApprovalWaitRow {
  id: number;
  parentId: number | null;
  status: string;
  workflowStatus?: string | null;
  autoApprovePlan?: unknown;
  autoRunQueued?: boolean;
  autoRunWaitingForSlot?: boolean;
  autoRunWaitReason?: NextUpWaitReason | null;
  subtasks?: ApprovalWaitRow[];
}

function collectCandidates(tasks: ApprovalWaitRow[]): ApprovalWaitRow[] {
  return tasks.flatMap((task) => [
    ...(task.workflowStatus === 'plan_created' &&
    task.status !== 'done' &&
    task.status !== 'cancelled'
      ? [task]
      : []),
    ...collectCandidates(task.subtasks ?? []),
  ]);
}

/** Start of each candidate's wait (null = unknown); tasks that do not wait are absent. */
async function readWaits(
  prisma: PrismaClient,
  candidates: ApprovalWaitRow[],
): Promise<Map<number, string | null>> {
  const executions = await prisma.agentExecution.findMany({
    where: { status: { in: ['pending', 'running', 'waiting_for_input'] } },
    select: { session: { select: { config: { select: { taskId: true } } } } },
  });
  const executing = new Set(executions.map((e) => e.session.config.taskId));
  const items = await prisma.workflowQueueItem.findMany({
    where: {
      taskId: { in: candidates.map((t) => t.id) },
      status: { in: ['waiting_approval', 'queued', 'running'] },
    },
    orderBy: { id: 'desc' },
    select: { taskId: true, status: true, result: true, updatedAt: true },
  });
  const settings = await prisma.userSettings.findFirst({
    select: { autoApprovePlan: true, autoApproveSubtaskPlan: true },
  });

  const waits = new Map<number, string | null>();
  for (const task of candidates) {
    if (executing.has(task.id)) continue;
    // The newest open item decides, as the approval-wait list reads it.
    const item = items.find((i) => i.taskId === task.id);
    const since = approvalWaitSince(item);
    if (since !== null) {
      waits.set(task.id, since);
      continue;
    }
    const last = await prisma.workflowTransition.findFirst({
      where: { taskId: task.id, ...NOT_RECORD_ONLY },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true, createdAt: true },
    });
    if (last && HUMAN_WAIT_CAUSES.includes(last.cause)) {
      waits.set(task.id, last.createdAt.toISOString());
      continue;
    }
    // NOTE: manual runs and stopped themes leave no item and no hold record. With every
    // auto-approve setting off, maybeAutoApprovePlan does nothing, so only a person can.
    const autoApproves =
      task.autoApprovePlan === true ||
      settings?.autoApprovePlan === true ||
      (task.parentId != null && settings?.autoApproveSubtaskPlan === true);
    if (!item && !autoApproves) waits.set(task.id, null);
  }
  return waits;
}

/**
 * Attach the approval wait to every waiting row, including nested subtasks. A row already
 * reading `awaiting_approval` keeps its reason. Nothing is claimed when a read fails.
 *
 * @param prisma - Prisma client. / Prisma クライアント
 * @param tasks - Task-list rows, mutated in place. / 注釈対象（直接書き換える）
 */
export async function attachApprovalWaitStatus(
  prisma: PrismaClient,
  tasks: ApprovalWaitRow[],
): Promise<void> {
  const candidates = collectCandidates(tasks);
  if (candidates.length === 0) return;
  let waits: Map<number, string | null>;
  try {
    waits = await readWaits(prisma, candidates);
  } catch {
    // A wait that cannot be proven is not claimed (as for the CI wait).
    return;
  }
  for (const task of candidates) {
    const since = waits.get(task.id);
    if (since === undefined) continue;
    // A waiting card is not next in line.
    task.autoRunQueued = false;
    task.autoRunWaitingForSlot = false;
    if (task.autoRunWaitReason?.kind !== 'awaiting_approval') {
      task.autoRunWaitReason = {
        kind: 'awaiting_approval',
        blockingTaskIds: [],
        since,
        needsAction: true,
      };
    }
  }
}
