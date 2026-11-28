/**
 * ci-repair-handoff
 *
 * Hand-over at the end of a red-CI repair's implementer phase (task 1554): when a
 * task yielded its slot to this repair (state `parked`), the repair must not run its
 * verifier in the same dispatch. The item goes back to the queue at normal priority
 * with a `ciRepairContinuation` record, so the yielded task resumes first and the
 * repair's re-verify takes whatever slot is left.
 * Not responsible for parking the yielded task (ci-repair-preempt-park).
 */
import { listPreemptMarks } from './ci-repair-preempt-state';

const READ_TIMEOUT_MS = 1_500;

/**
 * Read a queue item's `result` JSON. `undefined` means unreadable (no DB, timeout, missing
 * row), `null` means the item has no result yet — callers must never overwrite what they
 * could not read.
 *
 * @param itemId - Queue item id / キュー項目ID
 * @returns The stored JSON, null, or undefined when unreadable / 読めなければ undefined
 */
export async function readItemResult(itemId: number): Promise<string | null | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { prisma } = await import('../../../../config');
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS);
    });
    const row = (await Promise.race([
      prisma.workflowQueueItem.findUnique({ where: { id: itemId }, select: { result: true } }),
      timeout,
    ])) as { result?: string | null } | null;
    return row ? (row.result ?? null) : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Merge a patch into an existing `result` JSON (keys of the patch win, the rest is kept).
 *
 * @param existing - Stored JSON or null / 既存の JSON
 * @param patch - Keys to add or replace / 追加・置換するキー
 * @returns The merged JSON string / マージ後の JSON
 */
export function mergeResultJson(existing: string | null, patch: Record<string, unknown>): string {
  let base: Record<string, unknown> = {};
  try {
    const parsed: unknown = existing ? JSON.parse(existing) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      base = parsed as Record<string, unknown>;
    }
  } catch {
    // An unparseable record is replaced rather than blocking the write.
  }
  return JSON.stringify({ ...base, ...patch });
}

/** Normal queue priority a repair item returns to after its implementer. */
const NORMAL_PRIORITY = 50;

type HandoffQueue = {
  updateStatus(
    id: number,
    status: string,
    extra?: { currentPhase?: string; result?: string },
  ): Promise<unknown>;
};

/**
 * Requeue a repair item after its implementer finished, when a parked task waits for it.
 *
 * @param queue - Queue service (status writes) / キューサービス
 * @param item - The repair's queue item / 修正の項目
 * @param result - The phase that just finished / 直前に終わったフェーズ結果
 * @param existingResult - The item's current `result` JSON, merged, never replaced / 既存の result
 * @returns true when the item was handed over and the loop must stop / 引き継いだら true
 */
export async function handOffAfterRepairImplementer(
  queue: HandoffQueue,
  item: { id: number; taskId: number },
  result: { role?: string; status?: string },
  existingResult?: string | null,
): Promise<boolean> {
  if (result.role !== 'implementer') return false;
  const waiting = listPreemptMarks().filter(
    ([, m]) => m.repairTaskId === item.taskId && m.state === 'parked',
  );
  if (waiting.length === 0) return false;
  const stored = existingResult !== undefined ? existingResult : await readItemResult(item.id);
  const merged = mergeResultJson(stored ?? null, {
    ciRepairContinuation: { phase: 'verify', after: result.status },
  });
  try {
    await queue.updateStatus(item.id, 'queued', {
      currentPhase: 'verify',
      result: merged,
    });
  } catch {
    return false;
  }
  try {
    // Priority is a column updateStatus cannot write; best effort so the yielded task wins.
    const { prisma } = await import('../../../../config');
    await prisma.workflowQueueItem.updateMany({
      where: { id: item.id, status: 'queued' },
      data: { priority: NORMAL_PRIORITY },
    });
  } catch {
    // The yielded task is released by the continuation record either way.
  }
  try {
    const { logCycleEvent } = await import('../../../observability');
    logCycleEvent('task.resumed_after_ci_repair', {
      task: item.taskId,
      via: 'implementer_handoff',
      msg: 'repair implementer finished — re-verify requeued so the yielded task resumes first',
    });
  } catch {
    // Logging must never block the hand-over.
  }
  return true;
}
