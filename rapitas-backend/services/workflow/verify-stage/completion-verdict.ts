/**
 * Verify completion verdict
 *
 * The single place that decides whether a verifier run may be called 完了.
 * Everything it cannot prove from the run's own records is `checking`. Pure: not
 * responsible for reading the records (stage-query.ts).
 */
import type {
  VerifyCompletion,
  VerifySettleOutcome,
  VerifyStage,
  VerifyStageResult,
  VerifyStop,
} from './stage-types';

/** One stage run with the positions of its records in write order. */
export interface RecordedStage {
  executionId: number | null;
  stage: VerifyStage;
  result: VerifyStageResult | null;
  reason: string | null;
  startedOrder: number;
  /** -1 while unfinished. */
  finishedOrder: number;
}

export interface RecordedSettle {
  executionId: number | null;
  outcome: VerifySettleOutcome;
  reason: string | null;
  order: number;
}

export interface VerifyRecords {
  stages: RecordedStage[];
  settles: RecordedSettle[];
}

// An unreviewed stage did go on to publication, so it is not a stop.
const wentThrough = (result: VerifyStageResult | null) =>
  result === 'passed' || result === 'skipped' || result === 'unreviewed';

/**
 * @param stages - Stage runs of one execution or session / 対象の段
 * @param settles - Their settle records / 対象の終了記録
 * @returns The latest settle written after every stage record, or null / 全段より後の終了記録
 */
export function currentSettle(
  stages: RecordedStage[],
  settles: RecordedSettle[],
): RecordedSettle | null {
  const lastStage = Math.max(-1, ...stages.flatMap((s) => [s.startedOrder, s.finishedOrder]));
  let latest: RecordedSettle | null = null;
  for (const settle of settles) {
    if (settle.order > lastStage && (!latest || settle.order > latest.order)) latest = settle;
  }
  return latest;
}

/**
 * The stop the records name, from the settle when there is one and otherwise
 * from the stage that ended last.
 *
 * @param stages - Stage runs in scope / 対象の段
 * @param settles - Their settle records / 対象の終了記録
 * @returns The stop, or null when nothing says the work stopped / 停止
 */
export function recordedStop(
  stages: RecordedStage[],
  settles: RecordedSettle[],
): VerifyStop | null {
  const ended = stages.filter((s) => s.result).sort((a, b) => a.finishedOrder - b.finishedOrder);
  const last = ended[ended.length - 1];
  const settle = currentSettle(stages, settles);
  if (settle) {
    if (settle.outcome === 'passed') return null;
    const bad = ended.filter((s) => !wentThrough(s.result));
    const culprit = bad[bad.length - 1] ?? last;
    if (!culprit) return null;
    return {
      stage: culprit.stage,
      result: settle.outcome,
      reason: settle.reason ?? culprit.reason,
    };
  }
  if (!last || wentThrough(last.result)) return null;
  return { stage: last.stage, result: last.result as VerifyStop['result'], reason: last.reason };
}

/**
 * @param input - The run, its execution status, whether work is still going and
 *   the task's records (null when unreadable) / 判定の材料
 * @returns `done` only on positive evidence from this very run / 判定
 */
export function judgeVerifyCompletion(input: {
  executionId: number | null;
  executionStatus: string | null;
  live: boolean;
  records: VerifyRecords | null;
}): VerifyCompletion {
  const { executionId, executionStatus, live, records } = input;
  const verdict = (
    state: VerifyCompletion['state'],
    stop: VerifyStop | null = null,
  ): VerifyCompletion => ({ executionId, state, live, readable: records !== null, stop });

  if (!records || executionId === null || live) return verdict('checking');
  const stages = records.stages.filter((s) => s.executionId === executionId);
  if (stages.length === 0) return verdict('checking');
  const settles = records.settles.filter((s) => s.executionId === executionId);
  const stop = recordedStop(stages, settles);
  if (stop) return verdict('stopped', stop);
  const proven =
    executionStatus === 'completed' &&
    stages.every((s) => s.result !== null) &&
    currentSettle(stages, settles)?.outcome === 'passed';
  return verdict(proven ? 'done' : 'checking');
}
