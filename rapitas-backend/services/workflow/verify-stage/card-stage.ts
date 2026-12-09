/**
 * Card stage
 *
 * Which step of the post-verify work a task card names, picked from the stage
 * records. Pure: reading the records is stage-query.ts, and whether the
 * publication is still running is the caller's question.
 */
import { STAGE_INSTANCE_ID } from './stage-recorder';
import type { VerifyStage, VerifyStageResult } from './stage-types';

/** The four steps a card tells apart. */
export type CardStage = 'check' | 'sync' | 'recheck' | 'publish';

// NOTE: Not STAGE_DISPLAY — its `syncing` does not tell the merge from the
// re-check. `diff_review` has no card stage: the card already says 差分レビュー中.
const CARD_STAGE: Record<VerifyStage, CardStage | null> = {
  diff_review: null,
  pre_save_check: 'check',
  local_commit: 'check',
  harness_sync: 'sync',
  verification_gate: 'check',
  base_sync: 'sync',
  base_sync_gate: 'recheck',
  reverification_gate: 'recheck',
  push: 'publish',
  pr_creation: 'publish',
};

/** The parts of a task's records the choice needs; `order` is the read order. */
export interface CardStageRecords {
  stages: ReadonlyArray<{
    stage: VerifyStage;
    result: VerifyStageResult | null;
    startedOrder: number;
    /** -1 while the stage is unfinished. */
    finishedOrder: number;
    started: { instanceId: string };
  }>;
  settles: ReadonlyArray<{ order: number }>;
}

/**
 * The newest unfinished stage, or between two stages the last one that passed.
 * Nothing once a stage failed and no later stage has started: the work stopped.
 *
 * @param records - One task's stage and settle records / タスクの段と終了の記録
 * @param instanceId - This boot's id; other boots' stages are dead / 現在の起動
 * @returns The card stage, or null / カードに出す段階
 */
export function pickCardStage(
  { stages, settles }: CardStageRecords,
  instanceId: string = STAGE_INSTANCE_ID,
): CardStage | null {
  const mine = stages.filter((s) => s.started.instanceId === instanceId);
  const settledAt = Math.max(-1, ...settles.map((s) => s.order));
  const since = mine.filter((s) => s.startedOrder > settledAt);

  const stopped = since.filter(
    (s) => s.result !== null && s.result !== 'passed' && s.result !== 'skipped',
  );
  const stoppedAt = Math.max(-1, ...stopped.map((s) => s.finishedOrder));
  if (stoppedAt >= 0 && !mine.some((s) => s.startedOrder > stoppedAt)) return null;

  const running = mine
    .filter((s) => s.result === null)
    .sort((a, b) => b.startedOrder - a.startedOrder);
  const passed = since
    .filter((s) => s.result === 'passed')
    .sort((a, b) => b.finishedOrder - a.finishedOrder);
  const chosen = running[0] ?? passed[0];
  // A stage name this code does not know has no entry: claim nothing.
  return chosen ? (CARD_STAGE[chosen.stage] ?? null) : null;
}
