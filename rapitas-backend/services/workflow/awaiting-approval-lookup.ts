/**
 * awaiting-approval-lookup
 *
 * Lists the tasks whose plan waits for a human, and why (task 1738): `plan_created` with either a
 * `waiting_approval` queue item or an `approval` parked mark. Reads only — handing the slot back
 * is auto-run/auto-run-release-awaiting-approval.ts.
 */
// NOTE: the barrel client (not config/database) on purpose, as in awaiting-ci-lookup.ts: the
// route tests mock '../../config' and must not fall through to a real database.
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { parseParkResult } from './auto-run/parallel/parked-mark';

const log = createLogger('awaiting-approval-lookup');

// NOTE: mirror PLAN_GROWTH_HOLD_CAUSE (plan-growth-gate.ts) and PLAN_FORBIDDEN_CHANGE_HOLD_CAUSE
// (forbidden-change-plan-hold.ts). Not imported: those modules pull in heavy dependencies. The
// test pins the equality.
export const GROWTH_HOLD_CAUSE = 'plan_growth_hold';
export const FORBIDDEN_CHANGE_HOLD_CAUSE = 'plan_forbidden_change_hold';

const REJECTED_CAUSE = 'manual_plan_rejected';
const APPROVED_CAUSE = 'manual_plan_approved';

/** Why the plan waits; `manual_approval` is the default when no record says otherwise. */
export type ApprovalWaitCause =
  | typeof GROWTH_HOLD_CAUSE
  | typeof FORBIDDEN_CHANGE_HOLD_CAUSE
  | typeof REJECTED_CAUSE
  | 'manual_approval';

/** One task whose plan waits for a human. */
export interface AwaitingApprovalEntry {
  taskId: number;
  title: string;
  cause: ApprovalWaitCause;
  /** The rejection reason a person gave; null otherwise. / 却下理由 */
  detail: string | null;
  since: string;
}

interface ReasonRow {
  taskId: number | null;
  cause: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  metadata: string | null;
}

interface OpenItem {
  taskId: number;
  status: string;
  result: string | null;
  updatedAt: Date;
}

function rejectionReason(metadata: string | null): string | null {
  try {
    const parsed = JSON.parse(metadata ?? '{}') as { reason?: unknown } | null;
    return typeof parsed?.reason === 'string' ? parsed.reason : null;
  } catch {
    return null;
  }
}

/** Why one task waits, from its transitions newest first. */
function reasonFrom(rows: ReasonRow[]): Pick<AwaitingApprovalEntry, 'cause' | 'detail'> {
  // NOTE: holds count only within the current wait (since the task last entered plan_created),
  // so a hold of an earlier plan is not shown. A rejection stays in force across re-saves until
  // a manual approval (plan-auto-approve.policy.ts), so it is searched past that boundary.
  let inCurrentWait = true;
  for (const row of rows) {
    if (row.cause === REJECTED_CAUSE) {
      return { cause: REJECTED_CAUSE, detail: rejectionReason(row.metadata) };
    }
    if (row.cause === APPROVED_CAUSE) break;
    if (
      inCurrentWait &&
      (row.cause === GROWTH_HOLD_CAUSE || row.cause === FORBIDDEN_CHANGE_HOLD_CAUSE)
    ) {
      return { cause: row.cause, detail: null };
    }
    if (row.toStatus === 'plan_created' && row.fromStatus !== 'plan_created') inCurrentWait = false;
  }
  return { cause: 'manual_approval', detail: null };
}

/** When the wait on this item began, or null when the item is not an approval wait. */
function waitSince(item: OpenItem | undefined): string | null {
  if (item?.status === 'waiting_approval') return item.updatedAt.toISOString();
  if (item?.status !== 'queued') return null;
  const mark = parseParkResult(item.result);
  return mark?.kind === 'approval' ? mark.since : null;
}

/**
 * Read the approval waits, oldest first.
 *
 * @param themeId - Theme to narrow to; omit for every task / テーマID（省略で全件）
 * @returns Waiting tasks with their reason / 理由つきの承認待ち一覧
 * @throws When a read fails: "none" would be a false answer. / 読み取り失敗時
 */
export async function readAwaitingApproval(themeId?: number): Promise<AwaitingApprovalEntry[]> {
  const tasks = await prisma.task.findMany({
    where: {
      ...(themeId !== undefined ? { themeId } : {}),
      workflowStatus: 'plan_created',
      status: { notIn: ['done', 'cancelled'] },
    },
    select: { id: true, title: true },
  });
  if (tasks.length === 0) return [];

  const items: OpenItem[] = await prisma.workflowQueueItem.findMany({
    where: {
      taskId: { in: tasks.map((t) => t.id) },
      status: { in: ['waiting_approval', 'queued', 'running'] },
    },
    orderBy: { id: 'desc' },
    select: { taskId: true, status: true, result: true, updatedAt: true },
  });
  // The newest open item decides, as parkApprovalWait reads it.
  const waiting = tasks.flatMap((task) => {
    const since = waitSince(items.find((i) => i.taskId === task.id));
    return since === null ? [] : [{ taskId: task.id, title: task.title, since }];
  });
  if (waiting.length === 0) return [];

  const rows: ReasonRow[] = await prisma.workflowTransition.findMany({
    where: {
      taskId: { in: waiting.map((w) => w.taskId) },
      OR: [
        {
          cause: {
            in: [GROWTH_HOLD_CAUSE, FORBIDDEN_CHANGE_HOLD_CAUSE, REJECTED_CAUSE, APPROVED_CAUSE],
          },
        },
        { toStatus: 'plan_created' },
      ],
    },
    orderBy: { id: 'desc' },
    select: { taskId: true, cause: true, fromStatus: true, toStatus: true, metadata: true },
  });

  return waiting
    .map((w) => ({ ...w, ...reasonFrom(rows.filter((r) => r.taskId === w.taskId)) }))
    .sort((a, b) => a.since.localeCompare(b.since) || a.taskId - b.taskId);
}

/**
 * {@link readAwaitingApproval} for the state API: a failed list must not fail the whole state.
 *
 * @param themeId - Theme / テーマID
 * @returns The waits, or [] when they could not be read / 一覧（読めなければ空）
 */
export async function listAwaitingApproval(themeId: number): Promise<AwaitingApprovalEntry[]> {
  try {
    return await readAwaitingApproval(themeId);
  } catch (err) {
    // NOTE: optional call — some route tests stub the logger without `warn`, and a log line must
    // never turn this swallowed failure into a failed state response.
    log.warn?.({ err, themeId }, '[awaiting-approval] could not list the approval waits');
    return [];
  }
}
