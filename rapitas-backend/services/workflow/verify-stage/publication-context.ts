/**
 * Publication context
 *
 * Carries the id of the publication running in this async chain, so the stage
 * and settle records it writes name their publication. Not responsible for the
 * records themselves (stage-recorder.ts).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage<{ taskId: number; publicationId: string }>();

/**
 * @param taskId - Task id / タスクID
 * @param publicationId - Id from beginPublication / 公開番号
 * @param fn - Work whose records belong to the publication / 公開に属する処理
 * @returns Whatever `fn` returns / `fn` の結果
 */
export function withPublicationContext<T>(taskId: number, publicationId: string, fn: () => T): T {
  return context.run({ taskId, publicationId }, fn);
}

/**
 * @param taskId - Task id / タスクID
 * @returns The surrounding publication's id when it is this task's / 公開番号
 */
export function currentPublicationId(taskId: number): string | undefined {
  const store = context.getStore();
  return store?.taskId === taskId ? store.publicationId : undefined;
}

/**
 * @param taskId - Task id / タスクID
 * @returns An optional record field naming the surrounding publication / 記録に付ける項目
 */
export const publicationField = (taskId: number): { publicationId?: string } => {
  const publicationId = currentPublicationId(taskId);
  return publicationId ? { publicationId } : {};
};
