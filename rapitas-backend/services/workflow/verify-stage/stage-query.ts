/**
 * Verify stage query
 *
 * Reads the stage and settle records back (the list the UI shows and the stop it
 * names) and closes what a restart cut off. Not responsible for recording
 * running stages (stage-recorder.ts) or judging completion
 * (completion-verdict.ts).
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { hasTrackedPublication } from '../publish/publication-activity';
import type { LandingMode } from './delivery-table';
import { recordedStop, type RecordedStage, type VerifyRecords } from './completion-verdict';
import { STAGE_INSTANCE_ID, currentVerifyStage } from './stage-recorder';
import {
  STAGE_FINISHED_EVENT,
  STAGE_STARTED_EVENT,
  STAGES_SETTLED_EVENT,
  stageCorrelationId,
  type StageFinishedPayload,
  type StageStartedPayload,
  type StagesSettledPayload,
  type VerifyStageRow,
  type VerifyStop,
} from './stage-types';

const SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const INTERRUPTED_REASON = 'バックエンドの再起動で処理が途切れました';

interface Pair extends RecordedStage {
  started: StageStartedPayload;
  finished: StageFinishedPayload | null;
}

interface TaskRecords extends VerifyRecords {
  stages: Pair[];
  settles: (VerifyRecords['settles'][number] & {
    taskId: number;
    delivery?: LandingMode;
    publicationId?: string;
  })[];
}

async function readRecords(
  where: { correlationId?: string },
  since?: Date,
  client?: Pick<PrismaClient, 'timelineEvent'>,
): Promise<TaskRecords> {
  const db = client ?? (await import('../../../config')).prisma;
  const events = await db.timelineEvent.findMany({
    where: {
      ...where,
      eventType: { in: [STAGE_STARTED_EVENT, STAGE_FINISHED_EVENT, STAGES_SETTLED_EVENT] },
      ...(since ? { createdAt: { gte: since } } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { eventType: true, payload: true },
  });
  const pairs = new Map<string, Pair>();
  const settles: TaskRecords['settles'] = [];
  events.forEach((event, order) => {
    let payload: StageStartedPayload & StageFinishedPayload & StagesSettledPayload;
    try {
      payload = JSON.parse(event.payload) as typeof payload;
    } catch {
      return;
    }
    if (event.eventType === STAGES_SETTLED_EVENT) {
      const { taskId, executionId, outcome, reason, delivery, publicationId } = payload;
      settles.push({
        taskId,
        executionId: executionId ?? null,
        outcome,
        reason,
        order,
        ...(delivery ? { delivery } : {}),
        ...(publicationId ? { publicationId } : {}),
      });
      return;
    }
    if (event.eventType === STAGE_STARTED_EVENT) {
      pairs.set(payload.stageRunId, {
        started: payload,
        finished: null,
        executionId: payload.executionId ?? null,
        stage: payload.stage,
        result: null,
        reason: null,
        startedOrder: order,
        finishedOrder: -1,
      });
      return;
    }
    const pair = pairs.get(payload.stageRunId);
    if (!pair) return;
    const { result, reason } = payload;
    Object.assign(pair, { finished: payload, result, reason, finishedOrder: order });
  });
  return { stages: [...pairs.values()], settles };
}

/**
 * @param client - Client to read with / 読み取りに使うクライアント
 * @param taskId - Task id / タスクID
 * @returns Every stage and settle record of the task, in order / タスクの段と終了の記録
 * @throws {Error} When the records cannot be read / 読み取り失敗時
 */
export function readTaskStageRecords(client: Pick<PrismaClient, 'timelineEvent'>, taskId: number) {
  return readRecords({ correlationId: stageCorrelationId(taskId) }, undefined, client);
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
 * @param executionId - Verifier execution to report / 対象の実行
 * @returns That run's stage rows and the task's records for the verdict / 段の行と判定の材料
 * @throws {Error} When the records cannot be read / 読み取り失敗時
 */
export async function readRunStages(
  taskId: number,
  executionId: number | null,
): Promise<{ rows: VerifyStageRow[]; records: VerifyRecords }> {
  const records = await readRecords({ correlationId: stageCorrelationId(taskId) });
  const mine =
    executionId === null ? [] : records.stages.filter((s) => s.executionId === executionId);
  return { rows: mine.map(toRow), records };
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
 * The stage the task stopped in, when the current session's records say its work
 * did not go through and nothing is running any more.
 *
 * @param taskId - Task id / タスクID
 * @returns The stop, or null (also when the records cannot be read) / 停止した段
 */
export async function readVerifyStop(taskId: number): Promise<VerifyStop | null> {
  if (currentVerifyStage(taskId) || hasTrackedPublication(taskId)) return null;
  try {
    // Most tasks have no stage records: skip the session lookup for them.
    const all = await readRecords({ correlationId: stageCorrelationId(taskId) });
    if (all.stages.length === 0) return null;
    const since = await latestSessionStart(taskId);
    const stages = all.stages.filter(
      (p) => !since || Date.parse(p.started.startedAt) >= since.getTime(),
    );
    return recordedStop(stages, all.settles);
  } catch {
    return null;
  }
}

/**
 * Sequences an earlier boot left between two stages: every stage of the run went
 * through but nothing says the publication ended.
 */
function cutBetweenStages({ stages, settles }: TaskRecords): StagesSettledPayload[] {
  const runs = new Map<string, Pair[]>();
  for (const pair of stages) {
    const key = `${pair.started.taskId}:${pair.started.executionId}`;
    runs.set(key, [...(runs.get(key) ?? []), pair]);
  }
  return [...runs.values()].flatMap((run) => {
    const { taskId, executionId } = run[0].started;
    // Records from before runs were attributed have no settle by design.
    if (executionId === undefined) return [];
    if (run.some((p) => !p.finished || p.started.instanceId === STAGE_INSTANCE_ID)) return [];
    const mine = settles.filter((s) => s.taskId === taskId && s.executionId === executionId);
    const lastOrder = Math.max(...run.map((p) => p.finishedOrder));
    if (mine.some((s) => s.order > lastOrder)) return [];
    // A stop the stages already name needs no second explanation.
    if (recordedStop(run, [])) return [];
    return [{ taskId, executionId, outcome: 'interrupted' as const, reason: INTERRUPTED_REASON }];
  });
}

/**
 * Close what an earlier boot left open as `interrupted`: unfinished stages, and
 * runs that stopped between two stages.
 *
 * @returns How many records were written / 書き足した件数
 * @throws {Error} When the records cannot be read or written / 読み書き失敗時
 */
export async function sweepInterruptedStages(): Promise<number> {
  const records = await readRecords({}, new Date(Date.now() - SWEEP_WINDOW_MS));
  const cut = records.stages.filter(
    (p) => !p.finished && p.started.instanceId !== STAGE_INSTANCE_ID,
  );
  const between = cutBetweenStages(records);
  if (cut.length + between.length === 0) return 0;
  const { appendEvent } = await import('../../memory/timeline');
  const append = (
    eventType: typeof STAGE_FINISHED_EVENT | typeof STAGES_SETTLED_EVENT,
    payload: StageFinishedPayload | StagesSettledPayload,
  ) =>
    appendEvent({
      eventType,
      actorType: 'system',
      correlationId: stageCorrelationId(payload.taskId),
      payload: { ...payload },
    });
  for (const { started } of cut) {
    await append(STAGE_FINISHED_EVENT, {
      taskId: started.taskId,
      stage: started.stage,
      stageRunId: started.stageRunId,
      executionId: started.executionId,
      result: 'interrupted',
      durationMs: null,
      reason: INTERRUPTED_REASON,
    });
  }
  for (const payload of between) await append(STAGES_SETTLED_EVENT, payload);
  return cut.length + between.length;
}
