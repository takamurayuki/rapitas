/**
 * ExecutionLedger
 *
 * In-memory register of the tasks whose phase is being started or run through
 * `WorkflowOrchestrator.advanceWorkflow`, whoever called it (the runner, a
 * delayed re-dispatch, an auto-approve, an HTTP handler). Lets the restart check
 * see a direct advance that has no queue item and may not yet have an execution
 * row. Memory only: after a restart nothing is running, so nothing needs to
 * survive. Not responsible for deciding whether an advance may start.
 */

/** A registration older than this no longer counts (backstop for a release that never ran). */
export const LEDGER_ENTRY_MAX_AGE_MS = 6 * 60 * 60 * 1000;
import { createLogger } from '../../../config/logger';
const log = createLogger('execution-ledger');

interface LedgerEntry {
  taskId: number;
  registeredAt: number;
  warned?: boolean;
  /** Set once the phase timeout gave up on this registration. */
  abandonedAt?: number;
  /** Only on a hold: the registration counts exactly while this answers true. */
  stillActive?: () => boolean;
}

/**
 * A hold counts for as long as its work runs, however old: the max age is for a
 * release that never ran, and must not hide work that is still running (task 1789).
 */
const isCounted = (entry: LedgerEntry, now: number): boolean =>
  entry.stillActive ? entry.stillActive() : now - entry.registeredAt < LEDGER_ENTRY_MAX_AGE_MS;

const entries = new Map<symbol, LedgerEntry>();

/**
 * Register one running advance of a task.
 *
 * @param taskId - Task being advanced / 進めているタスクID
 * @param now - Clock override for tests / 現在時刻（テスト用）
 * @returns Release function; safe to call more than once / 解除関数（多重呼び出し可）
 */
export function registerExecution(taskId: number, now: number = Date.now()): () => void {
  const key = Symbol(`advance:${taskId}`);
  entries.set(key, { taskId, registeredAt: now });
  return () => {
    entries.delete(key);
  };
}

/**
 * Task ids with a registered advance, one per task.
 *
 * Entries older than LEDGER_ENTRY_MAX_AGE_MS are skipped so a release that never
 * ran cannot hold a restart back for good. A hold is not aged out while its work
 * runs; an idle one is dropped silently once it reaches that age. New work is not
 * frozen by it for good: a restart wait expires on its own (RESTART_WAIT_MAX_MS).
 *
 * @param now - Clock override for tests / 現在時刻（テスト用）
 * @returns Distinct task ids / 重複排除したタスクID
 */
export function getLedgerTaskIds(now: number = Date.now()): number[] {
  const ids = new Set<number>();
  for (const [key, entry] of entries) {
    if (isCounted(entry, now)) ids.add(entry.taskId);
    else if (entry.stillActive) {
      // Kept while young: abandoned work may still start a publication.
      if (now - entry.registeredAt >= LEDGER_ENTRY_MAX_AGE_MS) entries.delete(key);
    } else if (!entry.warned) {
      entry.warned = true;
      log.warn(
        { taskId: entry.taskId, registeredAt: entry.registeredAt },
        '実行台帳の登録が6時間を超えたため再起動の観測から除外しました',
      );
    }
  }
  return [...ids];
}

/**
 * Every registration that still counts, with its registration time.
 *
 * Read-only, for diagnostics: unlike getLedgerTaskIds it neither warns nor marks
 * an expired entry, so looking never changes what the restart check will log.
 *
 * @param now - Clock override for tests / 現在時刻（テスト用）
 * @returns One item per registration that counts / 数える登録ごとの一覧
 */
export function getLedgerRegistrations(
  now: number = Date.now(),
): Array<{ taskId: number; registeredAt: number }> {
  return [...entries.values()]
    .filter((entry) => isCounted(entry, now))
    .map(({ taskId, registeredAt }) => ({ taskId, registeredAt }));
}

/**
 * Mark the task's current registrations as given up by the phase timeout. They
 * stay registered; only the restart check treats them differently.
 *
 * @param taskId - Task whose run timed out / 時間切れになったタスクID
 * @param now - Clock override for tests / 現在時刻（テスト用）
 */
export function abandonExecutions(taskId: number, now: number = Date.now()): void {
  for (const entry of entries.values()) {
    if (entry.taskId === taskId) entry.abandonedAt = now;
  }
}

/**
 * When the task's registrations were abandoned.
 *
 * @param taskId - Task to check / 対象タスクID
 * @param now - Clock override for tests / 現在時刻（テスト用）
 * @returns The latest abandon time, or null when nothing is abandoned or an
 *   unabandoned registration (a retry) is live / 放棄時刻。再試行の登録があれば null
 */
export function getAbandonedAt(taskId: number, now: number = Date.now()): number | null {
  let latest: number | null = null;
  for (const entry of entries.values()) {
    if (entry.taskId !== taskId || !isCounted(entry, now)) continue;
    if (entry.abandonedAt === undefined) return null;
    latest = Math.max(latest ?? entry.abandonedAt, entry.abandonedAt);
  }
  return latest;
}

/**
 * Keep an abandoned task counted whenever work it left behind is running, even
 * after its advance has released its own registration.
 *
 * @param taskId - Task to hold / 対象タスクID
 * @param stillActive - True while such work is running / 処理の実行中は true
 * @param now - Clock override for tests / 現在時刻（テスト用）
 */
export function registerExecutionHold(
  taskId: number,
  stillActive: () => boolean,
  now: number = Date.now(),
): void {
  entries.set(Symbol(`hold:${taskId}`), {
    taskId,
    registeredAt: now,
    abandonedAt: now,
    stillActive,
  });
}

/** Forget every entry (tests). */
export function resetExecutionLedger(): void {
  entries.clear();
}
