/**
 * Verify stage recorder
 *
 * Wraps one post-verify stage with a start and a finish record, and keeps which
 * stage of a task is running right now. Not responsible for judging a stage's
 * outcome (stage-ends.ts) or for reading the records back (stage-query.ts).
 *
 * NOTE: The "current stage" is in-process memory like
 * verify-completion-inflight.ts; the TimelineEvent rows are what survives.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  GATE_STAGES,
  STAGE_FINISHED_EVENT,
  STAGE_STARTED_EVENT,
  STAGES_SETTLED_EVENT,
  stageCorrelationId,
  type StagesSettledPayload,
  type StageEnd,
  type StageFinishedPayload,
  type StageStartedPayload,
  type VerifyStage,
} from './stage-types';
import { stageOwner } from './stage-owner';
import { publicationField } from './publication-context';

/** Tells this boot's stages apart from ones a restart cut off. */
export const STAGE_INSTANCE_ID = randomUUID();

const REASON_MAX_CHARS = 500;

const running = new Map<number, Map<string, { stage: VerifyStage; seq: number }>>();
const holds = new Map<number, Set<symbol>>();
/** Tail of each task's record queue; present while a write is still going. */
const writes = new Map<number, Promise<void>>();
const taskContext = new AsyncLocalStorage<number>();
let sequence = 0;
let clock: () => number = Date.now;

/** One line, no URL credentials (git failures can quote the remote), capped. */
function sanitizeReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const oneLine = reason
    .replace(/[\r\n]+/g, ' ')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]+@/gi, '$1***@');
  return Array.from(oneLine).slice(0, REASON_MAX_CHARS).join('');
}

type StageEvent =
  | typeof STAGE_STARTED_EVENT
  | typeof STAGE_FINISHED_EVENT
  | typeof STAGES_SETTLED_EVENT;
type StagePayload = StageStartedPayload | StageFinishedPayload | StagesSettledPayload;

async function write(eventType: StageEvent, payload: StagePayload): Promise<void> {
  try {
    const { appendEvent } = await import('../../memory/timeline');
    await appendEvent({
      eventType,
      actorType: 'system',
      correlationId: stageCorrelationId(payload.taskId),
      payload: { ...payload },
    });
  } catch {
    // appendEvent already logs; a lost record never changes the stage's outcome.
  }
}

// Queued, never awaited by the stage: a stalled database must not hold up
// publication behind its own audit trail. One queue per task keeps the order.
function enqueue(eventType: StageEvent, payload: StagePayload): void {
  const { taskId } = payload;
  const next = (writes.get(taskId) ?? Promise.resolve()).then(() => write(eventType, payload));
  writes.set(taskId, next);
  void next.then(() => {
    if (writes.get(taskId) === next) writes.delete(taskId);
  });
}

/**
 * Run one stage between its start and finish records. `fn` starts synchronously
 * and the stage is registered as current before the first await.
 *
 * @param taskId - Task id / タスクID
 * @param stage - Stage name / 段の名前
 * @param fn - The stage's work / 段の処理
 * @param classify - Turns the work's value into a result (default: passed) / 結果の分類
 * @returns Whatever `fn` resolves to / `fn` の結果
 * @throws Whatever `fn` throws, after recording the stage as failed / `fn` の例外を再送出
 */
export async function traceVerifyStage<T>(
  taskId: number,
  stage: VerifyStage,
  fn: () => Promise<T>,
  classify: (value: T) => StageEnd = () => ({ result: 'passed' }),
): Promise<T> {
  const stageRunId = randomUUID();
  const startedAt = clock();
  const executionId = stageOwner(taskId);
  const runs = running.get(taskId) ?? new Map<string, { stage: VerifyStage; seq: number }>();
  running.set(taskId, runs.set(stageRunId, { stage, seq: ++sequence }));
  enqueue(STAGE_STARTED_EVENT, {
    taskId,
    stage,
    stageRunId,
    instanceId: STAGE_INSTANCE_ID,
    startedAt: new Date(startedAt).toISOString(),
    executionId,
    ...publicationField(taskId),
  });

  let end: StageEnd = { result: 'failed' };
  try {
    const value = await fn();
    end = classify(value);
    return value;
  } catch (error) {
    end = { result: 'failed', reason: error instanceof Error ? error.message : String(error) };
    throw error;
  } finally {
    const finished: StageFinishedPayload = {
      taskId,
      stage,
      stageRunId,
      executionId,
      ...publicationField(taskId),
      result: end.result,
      durationMs: clock() - startedAt,
      reason: sanitizeReason(end.reason),
      ...(GATE_STAGES.has(stage) ? { gate: end.reusedFromRunId ? 'reused' : 'ran' } : {}),
      ...(end.reusedFromRunId ? { reusedFromRunId: end.reusedFromRunId } : {}),
    };
    // Queued before the stage leaves memory, so the task counts as busy until
    // the finish row is written.
    enqueue(STAGE_FINISHED_EVENT, finished);
    runs.delete(stageRunId);
    if (runs.size === 0 && running.get(taskId) === runs) running.delete(taskId);
  }
}

/**
 * Record a stage that a stop request kept from running.
 *
 * @param taskId - Task id / タスクID
 * @param stage - The stage that would have run next / 次に走るはずだった段
 * @param reason - Why it stopped / 停止の理由
 */
export async function recordStoppedStage(
  taskId: number,
  stage: VerifyStage,
  reason: string,
): Promise<void> {
  await traceVerifyStage(
    taskId,
    stage,
    async () => null,
    () => ({ result: 'stopped', reason }),
  );
}

/**
 * Record a diff review that the work went past without anybody reading the diff.
 *
 * @param taskId - Task id / タスクID
 * @param reason - Why nobody read it / 読まれなかった理由
 */
export async function recordUnreviewedStage(taskId: number, reason: string): Promise<void> {
  await traceVerifyStage(
    taskId,
    'diff_review',
    async () => null,
    () => ({ result: 'unreviewed', reason }),
  );
}

/**
 * Record that a publication of the surrounding run is over. Queued behind the
 * stage records, so it is always read after them.
 *
 * @param taskId - Task id / タスクID
 * @param outcome - How the publication ended / 公開の結果
 * @param reason - Why it did not pass / 理由
 * @param delivery - How the work was delivered, when known / 届け方
 */
export function recordStagesSettled(
  taskId: number,
  outcome: StagesSettledPayload['outcome'],
  reason?: string | null,
  delivery?: StagesSettledPayload['delivery'],
): void {
  enqueue(STAGES_SETTLED_EVENT, {
    taskId,
    executionId: stageOwner(taskId),
    ...publicationField(taskId),
    outcome,
    reason: sanitizeReason(reason),
    ...(delivery ? { delivery } : {}),
  });
}

/**
 * Name the task for code below that has no task id (the git push).
 *
 * @param taskId - Task id / タスクID
 * @param fn - Work whose stages belong to the task / タスクに属する処理
 * @returns Whatever `fn` returns / `fn` の結果
 */
export function withVerifyStageTask<T>(taskId: number, fn: () => T): T {
  return taskContext.run(taskId, fn);
}

/**
 * Like {@link traceVerifyStage} for the task of the surrounding context; with no
 * context the work runs unrecorded.
 *
 * @param stage - Stage name / 段の名前
 * @param fn - The stage's work / 段の処理
 * @returns Whatever `fn` resolves to / `fn` の結果
 */
export function traceCurrentVerifyStage<T>(stage: VerifyStage, fn: () => Promise<T>): Promise<T> {
  const taskId = taskContext.getStore();
  return taskId === undefined ? fn() : traceVerifyStage(taskId, stage, fn);
}

/**
 * @param taskId - Task id / タスクID
 * @returns The most recently started stage still running, or null / 実行中の段
 */
export function currentVerifyStage(taskId: number): VerifyStage | null {
  let latest: { stage: VerifyStage; seq: number } | null = null;
  for (const run of running.get(taskId)?.values() ?? []) {
    if (!latest || run.seq > latest.seq) latest = run;
  }
  return latest?.stage ?? null;
}

/**
 * Mark that a verifier run's epilogue is still ahead, from before the agent
 * starts: its execution row turns `completed` before any stage is registered.
 *
 * @param taskId - Task id / タスクID
 * @returns Release function (safe to call twice) / 解放関数
 */
export function holdVerifyEpilogue(taskId: number): () => void {
  const mark = Symbol('verify-epilogue');
  const marks = holds.get(taskId) ?? new Set<symbol>();
  holds.set(taskId, marks.add(mark));
  return () => {
    marks.delete(mark);
    if (marks.size === 0 && holds.get(taskId) === marks) holds.delete(taskId);
  };
}

/**
 * @param taskId - Task id / タスクID
 * @returns True while a stage runs, its record is unwritten, or a verifier
 *   epilogue is ahead / 段・記録の書き込み・後処理が残る
 */
export function hasVerifyStageWork(taskId: number): boolean {
  return running.has(taskId) || holds.has(taskId) || writes.has(taskId);
}

/**
 * Wait for one task's queued records, giving up after a time limit. Never waits
 * for another task: a stalled write elsewhere must not hold a publication up.
 *
 * @param taskId - Task id / タスクID
 * @param timeoutMs - Longest wait / 待ちの上限
 */
export async function flushVerifyStageWritesForTask(
  taskId: number,
  timeoutMs = 2000,
): Promise<void> {
  const pending = writes.get(taskId);
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([pending, new Promise((done) => (timer = setTimeout(done, timeoutMs)))]);
  clearTimeout(timer);
}

/**
 * @returns Resolves once every queued record is written / 記録の書き込み完了を待つ
 */
export async function flushVerifyStageWrites(): Promise<void> {
  await Promise.all(writes.values());
}

/** Replace the clock (tests only). */
export function setVerifyStageClock(next: () => number): void {
  clock = next;
}

/** Forget every running stage and hold, and restore the clock (tests only). */
export function resetVerifyStageState(): void {
  running.clear();
  holds.clear();
  writes.clear();
  clock = Date.now;
}
