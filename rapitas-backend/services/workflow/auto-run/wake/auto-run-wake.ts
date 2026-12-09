/**
 * auto-run-wake
 *
 * Dependency-free in-process signal "something happened that may let a theme advance"
 * (an execution ended, the queue changed, a slot was released, a plan was approved).
 * Kept free of imports so any module can call it without a cycle or a mock to extend.
 * NOT cross-process: a write made by another process is picked up by the 60 s fallback tick.
 */

/** Why the scheduler was woken (for logs and tests). */
export type AutoRunWakeReason =
  | 'execution_finished'
  | 'queue_changed'
  | 'slot_released'
  | 'plan_approved'
  | 'scheduler_started'
  | 'merge_completed';

type Listener = (reason: AutoRunWakeReason) => void;

const listeners = new Set<Listener>();

/**
 * Subscribe to wake signals.
 *
 * @param fn - Called synchronously for every signal. / シグナルごとに同期で呼ばれる
 * @returns Unsubscribe function. / 購読解除
 */
export function onAutoRunWake(fn: Listener): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/**
 * Signal that a theme may now be able to advance. Never throws and never awaits.
 *
 * @param reason - What happened. / 出来事
 */
export function notifyAutoRunWake(reason: AutoRunWakeReason): void {
  for (const fn of listeners) {
    try {
      fn(reason);
    } catch {
      // A listener bug must never break the execution path that raised the event.
    }
  }
}

/** Test helper: drop every listener. */
export function resetAutoRunWake(): void {
  listeners.clear();
}

/** How long a signal raised inside a transaction waits so the commit can land first. */
export const AFTER_COMMIT_WAKE_DELAY_MS = 1_000;

/**
 * Signal from code that cannot know whether its transaction commits: delayed, never immediate.
 * A rolled-back write costs one harmless extra tick; a signal before the commit would let the
 * tick read the old state and sleep until the 60 s fallback.
 *
 * @param reason - What happened. / 出来事
 */
export function notifyAutoRunWakeAfterCommit(reason: AutoRunWakeReason): void {
  const timer = setTimeout(() => notifyAutoRunWake(reason), AFTER_COMMIT_WAKE_DELAY_MS);
  (timer as { unref?: () => void }).unref?.();
}
