/**
 * execution-segment-store
 *
 * Records where an execution row's current uninterrupted stretch began, as
 * append-only ActivityLog rows: heartbeatAt is overwritten, so a break must be
 * written down when it happens. Not responsible for computing the time budget
 * (task-iteration-budget-active-clock.ts) or for writing the heartbeat itself.
 */
import { createLogger } from '../../config/logger';
import {
  executionWorkedMs,
  type ExecutionSegment,
} from '../workflow/task-iteration-budget-active-clock';
import type { PrismaClientInstance } from './orchestrator/types';

const log = createLogger('execution-segment-store');

const SEGMENT_ACTION = 'agent_execution.segment_started';
/** A silence longer than this between beats means the run was not working in between. */
const SEGMENT_GAP_MS = 60_000;

/**
 * Read a task's recorded stretches.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task to read / 対象タスクID
 * @returns Stretches per execution id, oldest first / 実行IDごとの区間（開始順）
 * @throws Propagates the Prisma error on a failed read. / DB読み取り失敗時に例外を伝播
 */
export async function readExecutionSegments(
  prisma: PrismaClientInstance,
  taskId: number,
): Promise<Map<number, ExecutionSegment[]>> {
  const rows = await prisma.activityLog.findMany({
    where: { taskId, action: SEGMENT_ACTION },
    select: { metadata: true },
  });
  const segments = new Map<number, ExecutionSegment[]>();
  for (const { metadata } of rows) {
    let parsed: Record<string, unknown> | null;
    try {
      parsed = JSON.parse(metadata ?? 'null') as Record<string, unknown> | null;
    } catch {
      continue; // a corrupt row must not blind the whole judgement
    }
    const { executionId, segmentStartMs, carriedMs, baseMs } = parsed ?? {};
    if (
      typeof executionId !== 'number' ||
      typeof segmentStartMs !== 'number' ||
      typeof carriedMs !== 'number' ||
      typeof baseMs !== 'number'
    )
      continue;
    const list = segments.get(executionId) ?? [];
    list.push({ segmentStartMs, carriedMs, baseMs });
    segments.set(executionId, list);
  }
  for (const list of segments.values()) list.sort((a, b) => a.segmentStartMs - b.segmentStartMs);
  return segments;
}

/** The record a break produces, held until its write succeeds. */
interface PendingSegment {
  taskId: number;
  metadata: string;
}

/**
 * Per-heartbeat-timer detector of breaks in an execution's activity.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param executionId - Execution being kept alive / 対象実行ID
 * @param options - `resumed` marks a reused row, which always starts a stretch / 再利用行の指定
 * @param now - Clock, injectable for tests / 現在時刻
 * @returns `beforeBeat` (false: do not overwrite heartbeatAt this time) and `beatSucceeded` / beat前処理と成功通知
 */
export function createSegmentTracker(
  prisma: PrismaClientInstance,
  executionId: number,
  options: { resumed?: boolean },
  now: () => number = Date.now,
): { beforeBeat: () => Promise<boolean>; beatSucceeded: () => void } {
  let breakAtMs: number | null = options.resumed ? now() : null;
  let pending: PendingSegment | null = null;
  let lastBeatMs: number | null = null;
  let beatAtMs = 0;

  /** Must run before heartbeatAt is overwritten: the old value is where the work stopped. */
  const describeBreak = async (startMs: number): Promise<PendingSegment | null> => {
    const row = await prisma.agentExecution.findUnique({
      where: { id: executionId },
      select: {
        startedAt: true,
        completedAt: true,
        heartbeatAt: true,
        executionTimeMs: true,
        session: { select: { config: { select: { taskId: true } } } },
      },
    });
    const taskId = row?.session?.config?.taskId;
    if (!row || !taskId) return null;
    const previous = (await readExecutionSegments(prisma, taskId)).get(executionId) ?? [];
    const heartbeatAtMs = row.heartbeatAt?.getTime() ?? null;
    const carriedMs = executionWorkedMs(
      {
        id: executionId,
        // Judged as ended: "now" must not be filled in across the wait being cut out.
        status: 'interrupted',
        startedAtMs: row.startedAt?.getTime() ?? null,
        completedAtMs: row.completedAt?.getTime() ?? null,
        heartbeatAtMs,
        executionTimeMs: row.executionTimeMs,
      },
      previous,
      heartbeatAtMs ?? 0,
    );
    const baseMs = row.executionTimeMs ?? 0;
    return {
      taskId,
      metadata: JSON.stringify({ executionId, segmentStartMs: startMs, carriedMs, baseMs }),
    };
  };

  return {
    async beforeBeat() {
      beatAtMs = now();
      if (breakAtMs === null && lastBeatMs !== null && beatAtMs - lastBeatMs > SEGMENT_GAP_MS) {
        breakAtMs = beatAtMs;
      }
      if (breakAtMs !== null && !pending) {
        try {
          pending = await describeBreak(breakAtMs);
          if (!pending) breakAtMs = null; // no task to attribute it to
        } catch (err) {
          log.warn({ err, executionId }, 'Segment read failed — heartbeat withheld this beat');
          return false;
        }
      }
      if (pending) {
        try {
          await prisma.activityLog.create({
            data: { taskId: pending.taskId, action: SEGMENT_ACTION, metadata: pending.metadata },
          });
          pending = null;
          breakAtMs = null;
        } catch (err) {
          log.warn({ err, executionId }, 'Segment write failed — retrying on the next beat');
        }
      }
      return true;
    },
    beatSucceeded() {
      lastBeatMs = beatAtMs;
    },
  };
}
