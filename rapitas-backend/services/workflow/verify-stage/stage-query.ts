/**
 * Verify stage query
 *
 * Reads the stage records back (the list the UI shows and the stop it names) and
 * closes the stages a restart cut off. Not responsible for recording running
 * stages (stage-recorder.ts).
 */
import { hasTrackedPublication } from '../publish/publication-activity';
import { STAGE_INSTANCE_ID, currentVerifyStage } from './stage-recorder';
import {
  STAGE_FINISHED_EVENT,
  STAGE_STARTED_EVENT,
  stageCorrelationId,
  type StageFinishedPayload,
  type StageStartedPayload,
  type VerifyStageRow,
  type VerifyStop,
} from './stage-types';

const SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const INTERRUPTED_REASON = 'バックエンドの再起動で処理が途切れました';

interface Pair {
  started: StageStartedPayload;
  finished: StageFinishedPayload | null;
  /** Position of the finish record, to find the stage that ended last. */
  finishedOrder: number;
}

async function readPairs(where: { correlationId?: string }, since?: Date): Promise<Pair[]> {
  const { prisma } = await import('../../../config');
  const events = await prisma.timelineEvent.findMany({
    where: {
      ...where,
      eventType: { in: [STAGE_STARTED_EVENT, STAGE_FINISHED_EVENT] },
      ...(since ? { createdAt: { gte: since } } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { eventType: true, payload: true },
  });
  const pairs = new Map<string, Pair>();
  events.forEach((event, order) => {
    let payload: StageStartedPayload & StageFinishedPayload;
    try {
      payload = JSON.parse(event.payload) as StageStartedPayload & StageFinishedPayload;
    } catch {
      return;
    }
    if (event.eventType === STAGE_STARTED_EVENT) {
      pairs.set(payload.stageRunId, { started: payload, finished: null, finishedOrder: -1 });
      return;
    }
    const pair = pairs.get(payload.stageRunId);
    if (pair) Object.assign(pair, { finished: payload, finishedOrder: order });
  });
  return [...pairs.values()];
}

function toRow({ started, finished }: Pair): VerifyStageRow {
  return {
    stage: started.stage,
    stageRunId: started.stageRunId,
    startedAt: started.startedAt,
    result: finished?.result ?? null,
    durationMs: finished?.durationMs ?? null,
    reason: finished?.reason ?? null,
    ...(finished?.gate ? { gate: finished.gate } : {}),
  };
}

/**
 * @param taskId - Task id / タスクID
 * @param since - Only stages recorded from here on (the current session) / 起点
 * @returns The task's stage runs in start order / 開始順の段の一覧
 * @throws {Error} When the records cannot be read / 読み取り失敗時
 */
export async function listVerifyStages(taskId: number, since?: Date): Promise<VerifyStageRow[]> {
  return (await readPairs({ correlationId: stageCorrelationId(taskId) }, since)).map(toRow);
}

async function latestSessionStart(taskId: number): Promise<Date | undefined> {
  const { prisma } = await import('../../../config');
  const config = await prisma.developerModeConfig.findUnique({
    where: { taskId },
    select: { id: true },
  });
  if (!config) return undefined;
  const session = await prisma.agentSession.findFirst({
    where: { configId: config.id },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  return session?.createdAt;
}

/**
 * The stage the task stopped in, when the one that ended last in the current
 * session did not go through and nothing is running any more.
 *
 * @param taskId - Task id / タスクID
 * @returns The stop, or null (also when the records cannot be read) / 停止した段
 */
export async function readVerifyStop(taskId: number): Promise<VerifyStop | null> {
  if (currentVerifyStage(taskId) || hasTrackedPublication(taskId)) return null;
  try {
    const correlationId = stageCorrelationId(taskId);
    // Most tasks have no stage records: skip the session lookup for them.
    const all = await readPairs({ correlationId });
    if (all.length === 0) return null;
    const since = await latestSessionStart(taskId);
    const last = all
      .filter((p) => !since || Date.parse(p.started.startedAt) >= since.getTime())
      .filter((p) => p.finished)
      .sort((a, b) => b.finishedOrder - a.finishedOrder)[0]?.finished;
    if (!last || last.result === 'passed' || last.result === 'skipped') return null;
    return { stage: last.stage, result: last.result, reason: last.reason };
  } catch {
    return null;
  }
}

/**
 * Close every unfinished stage of an earlier boot as `interrupted`.
 *
 * @returns How many finishes were written / 書き足した件数
 * @throws {Error} When the records cannot be read or written / 読み書き失敗時
 */
export async function sweepInterruptedStages(): Promise<number> {
  const cut = (await readPairs({}, new Date(Date.now() - SWEEP_WINDOW_MS))).filter(
    (p) => !p.finished && p.started.instanceId !== STAGE_INSTANCE_ID,
  );
  if (cut.length === 0) return 0;
  const { appendEvent } = await import('../../memory/timeline');
  for (const { started } of cut) {
    const payload: StageFinishedPayload = {
      taskId: started.taskId,
      stage: started.stage,
      stageRunId: started.stageRunId,
      result: 'interrupted',
      durationMs: null,
      reason: INTERRUPTED_REASON,
    };
    await appendEvent({
      eventType: STAGE_FINISHED_EVENT,
      actorType: 'system',
      correlationId: stageCorrelationId(started.taskId),
      payload: { ...payload },
    });
  }
  return cut.length;
}
