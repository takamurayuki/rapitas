/**
 * preview-ownership
 *
 * Stops the live previews an AGENT started once its phase ends. A preview a
 * human started is left to the idle sweep. Not responsible for judging who
 * sent a start request (the route does) or for stopping mechanics (the store).
 */
import { createLogger } from '../../../config/logger';
import { getTrackedOwner, stopPreview } from './preview-session-store';

const log = createLogger('preview-ownership');

// Phase counter per task, in the MAIN process: that is where the previews live.
const generations = new Map<number, number>();
// Generations of question-timeout continuations running inside the worker.
const continuationMarks = new Map<number, number>();

/**
 * @param taskId - Task whose phase or execution is starting. / 開始するタスクID
 * @returns The new generation. / 新しい世代番号
 */
export function beginPreviewGeneration(taskId: number): number {
  const next = currentPreviewGeneration(taskId) + 1;
  generations.set(taskId, next);
  return next;
}

/**
 * @param taskId - Task to check. / 対象タスクID
 * @returns The latest generation, 0 before any phase started. / 現在の世代
 */
export function currentPreviewGeneration(taskId: number): number {
  return generations.get(taskId) ?? 0;
}

/**
 * Stop the task's preview when an agent started it in generation `upTo` or
 * earlier. Never throws: cleanup must not change the phase result.
 *
 * @param taskId - Task whose phase ended. / 対象タスクID
 * @param upTo - Generation of the phase that ended. / 終わったフェーズの世代
 */
export async function stopAgentPreview(taskId: number, upTo: number): Promise<void> {
  try {
    const owner = getTrackedOwner(taskId);
    if (owner?.startedBy !== 'agent' || owner.generation > upTo) return;
    // No await between the check and the stop, so another start cannot slip in.
    await stopPreview(taskId);
  } catch (err) {
    log.warn({ err, taskId }, '[preview] failed to stop the agent preview');
  }
}

/**
 * Remember the current generations now and stop them later, so a phase that
 * begins while a forced stop is still running keeps its preview.
 *
 * @param taskIds - Tasks being force-stopped. / 強制停止するタスクID
 * @returns Stops the agent previews of the remembered generations. / 停止関数
 */
export function captureAgentPreviewStop(taskIds: Iterable<number>): () => Promise<void> {
  const marks = [...taskIds].map((id) => [id, currentPreviewGeneration(id)] as const);
  return async () => {
    await Promise.all(marks.map(([id, generation]) => stopAgentPreview(id, generation)));
  };
}

/**
 * Begin a generation for a continuation that only knows its execution.
 *
 * @param executionId - Execution being continued. / 継続する実行ID
 * @returns The task and generation, or null when the task is unknown. / 引けなければ null
 */
export async function beginPreviewGenerationForExecution(
  executionId: number,
): Promise<{ taskId: number; generation: number } | null> {
  try {
    // Dynamic: the database client must not load with every importer of this module.
    const { prisma } = await import('../../../config/database');
    const execution = await prisma.agentExecution.findUnique({
      where: { id: executionId },
      select: { session: { select: { config: { select: { taskId: true } } } } },
    });
    const taskId = execution?.session?.config?.taskId;
    if (typeof taskId !== 'number') return null;
    return { taskId, generation: beginPreviewGeneration(taskId) };
  } catch (err) {
    log.warn({ err, executionId }, '[preview] could not resolve the task of an execution');
    return null;
  }
}

/**
 * The worker process cannot see the preview records, so its question-timeout
 * continuation reports start and end as events the main process acts on.
 *
 * @param executionId - Execution the event belongs to. / 実行ID
 * @param taskId - Task the event belongs to. / タスクID
 * @param data - Event payload carrying the marker. / イベント本文
 */
export function observeContinuationMarker(
  executionId: number,
  taskId: number,
  data: unknown,
): void {
  const marker = data as
    | { questionTimeoutTriggered?: boolean; questionTimeoutFinished?: boolean }
    | undefined;
  if (marker?.questionTimeoutTriggered) {
    continuationMarks.set(executionId, beginPreviewGeneration(taskId));
  } else if (marker?.questionTimeoutFinished) {
    const generation = continuationMarks.get(executionId);
    continuationMarks.delete(executionId);
    if (generation !== undefined) void stopAgentPreview(taskId, generation);
  }
}
