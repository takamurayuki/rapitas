/**
 * Decision inbox ownership
 *
 * Who owns a task's `autoRunExcluded`. The column is a bare Boolean, so the
 * inbox keeps its own marks in `AssistantAction` (no schema change): an
 * exclusion it set, a release it made, and an invalidation written when a
 * person explicitly sets the flag. The inbox owns the flag only while its
 * latest exclusion has no later release or invalidation. Ordered by row id,
 * never by time, so two marks in the same millisecond still have an order.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';

type PrismaInstance = InstanceType<typeof PrismaClient>;

/** `AssistantAction.capabilityId` of an exclusion the inbox set. */
export const INBOX_EXCLUDE_CAPABILITY = 'decision-inbox.exclude';
/** `AssistantAction.capabilityId` of an exclusion the inbox put back. */
export const INBOX_RELEASE_CAPABILITY = 'decision-inbox.release';
/** `AssistantAction.capabilityId` written when a person takes the flag over. */
export const INBOX_INVALIDATE_CAPABILITY = 'decision-inbox.invalidate';

export const INBOX_MARK_CAPABILITIES = [
  INBOX_EXCLUDE_CAPABILITY,
  INBOX_RELEASE_CAPABILITY,
  INBOX_INVALIDATE_CAPABILITY,
];

/** The part of an `AssistantAction` row ownership is read from. */
export interface InboxMarkRow {
  id: number;
  taskId: number | null;
  capabilityId: string;
}

/**
 * The live inbox exclusion per task.
 *
 * @param rows - Inbox marks in any order / 受付箱の記録
 * @returns taskId → id of the exclusion mark the inbox still owns / 有効な付与行ID
 */
export function activeInboxExcludes(rows: InboxMarkRow[]): Map<number, number> {
  const active = new Map<number, number>();
  for (const r of [...rows].sort((a, b) => a.id - b.id)) {
    if (r.taskId == null) continue;
    if (r.capabilityId === INBOX_EXCLUDE_CAPABILITY) active.set(r.taskId, r.id);
    else if (INBOX_MARK_CAPABILITIES.includes(r.capabilityId)) active.delete(r.taskId);
  }
  return active;
}

/**
 * Whether a mark records a person explicitly clearing `autoRunExcluded`.
 *
 * NOTE: The mark must name a human source. PATCH /tasks/:id is open to agents too, and an
 * agent clearing the flag must not count as the person's decision on a `[Security]` task.
 *
 * @param mark - The task's newest inbox mark, if any / タスクの最新の記録
 * @returns True only for a human's invalidation whose value is false / 人が除外を外した記録なら true
 */
export function personClearedFlag(
  mark: { capabilityId: string; resultJson: string | null } | null,
): boolean {
  if (mark?.capabilityId !== INBOX_INVALIDATE_CAPABILITY) return false;
  try {
    const r = JSON.parse(mark.resultJson ?? '{}') as { value?: unknown; human?: unknown };
    return r.value === false && typeof r.human === 'string' && r.human.length > 0;
  } catch {
    return false;
  }
}

/**
 * The `AssistantAction.create` arguments recording that a person explicitly
 * set `autoRunExcluded`. The caller writes it in the same transaction as the
 * task update. Written even when the inbox owns nothing yet: a sync that
 * excludes between this read and the update still gets a lower row id, so
 * the person's later write is what stands (`excludeId` is then null here).
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task being updated / 対象タスク
 * @param value - The value the person set / 設定値
 * @param source - Where the update came from / 更新元
 * @param human - Label of the human source that sent it, if the route resolved one / 人の発行元
 * @returns Create args; null only for a client without the delegate / 作成引数
 */
export async function buildInboxInvalidation(
  db: PrismaInstance,
  taskId: number,
  value: boolean,
  source: string,
  human?: string,
): Promise<Parameters<PrismaInstance['assistantAction']['create']>[0] | null> {
  // NOTE: a stand-in client without the delegate (unit-test mocks) has no marks to invalidate.
  if (!db.assistantAction) return null;
  const rows = await db.assistantAction.findMany({
    where: { taskId, capabilityId: { in: INBOX_MARK_CAPABILITIES } },
    select: { id: true, taskId: true, capabilityId: true },
    orderBy: { id: 'asc' },
  });
  const excludeId = activeInboxExcludes(rows).get(taskId) ?? null;
  return {
    data: {
      taskId,
      capabilityId: INBOX_INVALIDATE_CAPABILITY,
      status: 'executed',
      resultJson: JSON.stringify({ excludeId, value, source, ...(human ? { human } : {}) }),
    },
  };
}
