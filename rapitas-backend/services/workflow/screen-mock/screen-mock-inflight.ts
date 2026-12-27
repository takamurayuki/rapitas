/**
 * screen-mock-inflight
 *
 * Which tasks this backend process is drawing mocks for right now. A mock round is drawn
 * inside the process, so after a restart nothing is in this set and a round still marked
 * "generating" has nobody drawing it. Not responsible for recovering such rounds
 * (screen-mock-recovery.ts).
 */

const drawing = new Map<number, number>();

/**
 * Note that this process started drawing mocks for a task. Nested calls are counted.
 *
 * @param taskId - Task / タスクID
 */
export function markMockGenerating(taskId: number): void {
  drawing.set(taskId, (drawing.get(taskId) ?? 0) + 1);
}

/**
 * Note that one drawing for a task ended, whatever its outcome.
 *
 * @param taskId - Task / タスクID
 */
export function clearMockGenerating(taskId: number): void {
  const left = (drawing.get(taskId) ?? 0) - 1;
  if (left > 0) drawing.set(taskId, left);
  else drawing.delete(taskId);
}

/**
 * Whether this process is drawing mocks for a task.
 *
 * @param taskId - Task / タスクID
 * @returns True while a drawing runs here / このプロセスで作成中なら true
 */
export function isMockGeneratingHere(taskId: number): boolean {
  return drawing.has(taskId);
}
