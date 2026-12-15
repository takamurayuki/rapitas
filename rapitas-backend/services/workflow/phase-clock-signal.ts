/**
 * phase-clock-signal
 *
 * Carries two facts from inside a phase run to the clock that races it: the
 * execution lock was acquired, and an agent is about to start. Bound to the run's
 * own async chain, so an abandoned run never reaches a newer run's clock.
 * Not responsible for timing. Keep it free of project imports (the lock uses it).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** What a phase clock listens to. */
export interface PhaseClockSignals {
  lockAcquired(taskId: number, owner: symbol): void;
  /** May throw to refuse the start. */
  agentStarting(taskId: number): void;
}

const storage = new AsyncLocalStorage<PhaseClockSignals>();

/**
 * @param signals - Listener of this run. / この実行の受け手
 * @param fn - The run; everything it awaits reports to `signals`. / 実行本体
 * @returns Whatever `fn` returns. / `fn` の戻り値
 */
export function runWithPhaseClock<T>(signals: PhaseClockSignals, fn: () => T): T {
  return storage.run(signals, fn);
}

/**
 * @param taskId - Task whose execution lock was taken. / ロックを取ったタスク
 * @param owner - Identity of that lease. / 所有者
 */
export function notifyLockAcquired(taskId: number, owner: symbol): void {
  storage.getStore()?.lockAcquired(taskId, owner);
}

/**
 * Announce an agent start. No-op outside a clocked run.
 *
 * @param taskId - Task the agent runs for. / 対象タスク
 * @throws {ExecutionCancelledError} When the run's preparation limit already passed. / 準備の上限後
 */
export function notifyAgentStarting(taskId: number): void {
  storage.getStore()?.agentStarting(taskId);
}
