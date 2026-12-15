/**
 * Verify stage owner
 *
 * Which verifier execution the stage records written below belong to, carried
 * down the async call chain. A record that cannot be attributed stays null and
 * never completes any run. Not responsible for writing records.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';

const VERIFIER_MODE = 'workflow-verifier';

const owner = new AsyncLocalStorage<{ taskId: number; executionId: number | null }>();

/**
 * @param taskId - Task of the record / 記録するタスク
 * @returns The owning execution, or null / 帰属する実行
 */
export function stageOwner(taskId: number): number | null {
  const current = owner.getStore();
  return current?.taskId === taskId ? current.executionId : null;
}

/**
 * Run `fn` with an owning execution. Work already owned for the same task keeps
 * its owner; another task's owner is never inherited (a parent publication can
 * start inside a subtask's run).
 *
 * @param taskId - Task id / タスクID
 * @param resolve - Looks the execution up; a failure means unknown / 実行の解決
 * @param fn - Work whose records belong to it / 対象の処理
 * @returns Whatever `fn` resolves to / `fn` の結果
 */
export async function withStageOwner<T>(
  taskId: number,
  resolve: () => number | null | Promise<number | null>,
  fn: () => Promise<T>,
): Promise<T> {
  if (owner.getStore()?.taskId === taskId) return fn();
  let executionId: number | null = null;
  try {
    executionId = await resolve();
  } catch {
    // Unknown owner: the records stay, and no run is completed by them.
  }
  // The callback awaits inside `run`: Bun drops the store from a bare return.
  return owner.run({ taskId, executionId }, async () => await fn());
}

async function latestExecution(sessionId: number) {
  const { prisma } = await import('../../../config');
  return prisma.agentExecution.findFirst({
    where: { sessionId, ...NOT_REVIEW_COST_ROW },
    orderBy: { createdAt: 'desc' },
    select: { id: true, status: true },
  });
}

/**
 * @param sessionId - Session of a verifier run / 検証役のセッション
 * @returns Its latest execution (review cost rows aside) / 最新の実行
 */
export async function sessionExecution(sessionId: number): Promise<number | null> {
  return (await latestExecution(sessionId))?.id ?? null;
}

/**
 * Owner for a publication started after a run (override, outage resume, retry):
 * the task's latest session must be a verifier whose execution completed.
 *
 * @param taskId - Task id / タスクID
 * @returns That execution, or null / 帰属する実行
 */
export async function afterRunExecution(taskId: number): Promise<number | null> {
  const { prisma } = await import('../../../config');
  const config = await prisma.developerModeConfig.findUnique({
    where: { taskId },
    select: { id: true },
  });
  if (!config) return null;
  const session = await prisma.agentSession.findFirst({
    where: { configId: config.id },
    orderBy: { createdAt: 'desc' },
    select: { id: true, mode: true },
  });
  if (session?.mode !== VERIFIER_MODE) return null;
  const execution = await latestExecution(session.id);
  return execution?.status === 'completed' ? execution.id : null;
}
