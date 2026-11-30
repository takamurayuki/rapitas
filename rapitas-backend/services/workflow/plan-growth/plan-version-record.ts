/**
 * Plan Version Record
 *
 * Records the size of every distinct plan.md version to `TimelineEvent`
 * (one row per version) and reads the record back. Called from
 * writeWorkflowFile, the choke point every plan save goes through. Does not
 * judge growth or carve work out (task 1622).
 *
 * NOTE: TimelineEvent, not WorkflowTransition — about fifteen readers take the
 * latest transition as the task's state (CI wait, retry drafts), and a record
 * row there would change their answers. TimelineEvent is outside the Task
 * cascade, so the record also survives a task deletion for reporting.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { measurePlanVersionMetrics, type PlanVersionMetrics } from './plan-metrics';

const log = createLogger('plan-version-record');

/** Timeline event type carrying one plan version's size. */
export const PLAN_VERSION_EVENT = 'plan_version_metrics';

/** One recorded plan version. */
export interface PlanVersionRecord extends PlanVersionMetrics {
  taskId: number;
  /** 1-based, per task. */
  version: number;
  sha256: string;
  sizeBytes: number;
  /** Task workflowStatus when recorded, or null when it could not be read. */
  workflowStatus: string | null;
}

/** Outcome of one record attempt. */
export type PlanVersionRecordOutcome = 'recorded' | 'unchanged' | 'failed';

const correlationOf = (taskId: number) => `task_${taskId}`;

const chains = new Map<number, Promise<unknown>>();

/**
 * Run `fn` after every earlier plan write of the same task has finished.
 *
 * @param taskId - Task whose plan writes are serialised / 直列化するタスク
 * @param fn - The write to run / 実行する処理
 * @returns fn's result; fn's error is rethrown to the caller / fn の結果（例外はそのまま返す）
 */
export function withPlanWriteLock<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(taskId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  // A failed write must not break the chain for the next one.
  const tail = run.catch(() => {});
  chains.set(taskId, tail);
  void tail.then(() => {
    if (chains.get(taskId) === tail) chains.delete(taskId);
  });
  return run;
}

function parsePayload(payload: string | null | undefined): Partial<PlanVersionRecord> | null {
  try {
    const v = JSON.parse(payload ?? '') as unknown;
    return v && typeof v === 'object' ? (v as Partial<PlanVersionRecord>) : null;
  } catch {
    return null;
  }
}

async function readWorkflowStatus(taskId: number): Promise<string | null> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true },
    });
    return task?.workflowStatus ?? null;
  } catch {
    return null;
  }
}

/**
 * Record one plan version unless its content equals the latest recorded one.
 * Never throws: the record is bookkeeping and must not fail the save.
 *
 * @param taskId - Task the plan belongs to / 対象タスクID
 * @param content - Saved plan.md text / 保存した plan.md の内容
 * @param sha256 - sha256 of content / 内容の sha256
 * @param sizeBytes - UTF-8 size of content / 内容の UTF-8 バイト数
 * @returns recorded, unchanged (same as the latest version) or failed / 記録・同一のため省略・失敗
 */
export async function recordPlanVersion(
  taskId: number,
  content: string,
  sha256: string,
  sizeBytes: number,
): Promise<PlanVersionRecordOutcome> {
  try {
    const latest = await prisma.timelineEvent.findFirst({
      where: { eventType: PLAN_VERSION_EVENT, correlationId: correlationOf(taskId) },
      orderBy: { id: 'desc' },
      select: { payload: true },
    });
    const prev = latest ? parsePayload(latest.payload) : null;
    if (prev?.sha256 === sha256) return 'unchanged';
    const prevVersion = typeof prev?.version === 'number' ? prev.version : 0;
    const metrics = measurePlanVersionMetrics(content);
    if (metrics.declaredFileCount === 0) {
      // Visible so a plan written to dodge the measure (directories only) can be found.
      log.warn({ taskId }, '[plan-version-record] plan declares no files');
    }
    const record: PlanVersionRecord = {
      taskId,
      version: prevVersion + 1,
      sha256,
      sizeBytes,
      ...metrics,
      workflowStatus: await readWorkflowStatus(taskId),
    };
    await prisma.timelineEvent.create({
      data: {
        eventType: PLAN_VERSION_EVENT,
        actorType: 'system',
        correlationId: correlationOf(taskId),
        payload: JSON.stringify(record),
      },
    });
    return 'recorded';
  } catch (err) {
    log.warn({ err, taskId }, '[plan-version-record] failed to record plan version');
    return 'failed';
  }
}

/**
 * Read a task's recorded plan versions, oldest first.
 *
 * @param taskId - Task to read / 対象タスクID
 * @returns Recorded versions; [] when none or on read failure / 記録した版（無い・失敗時は空）
 */
export async function listPlanVersions(taskId: number): Promise<PlanVersionRecord[]> {
  try {
    const rows = await prisma.timelineEvent.findMany({
      where: { eventType: PLAN_VERSION_EVENT, correlationId: correlationOf(taskId) },
      orderBy: { id: 'asc' },
      select: { payload: true },
    });
    return rows
      .map((r) => parsePayload(r.payload))
      .filter((p): p is PlanVersionRecord => p != null && typeof p.version === 'number');
  } catch (err) {
    log.warn({ err, taskId }, '[plan-version-record] failed to list plan versions');
    return [];
  }
}
