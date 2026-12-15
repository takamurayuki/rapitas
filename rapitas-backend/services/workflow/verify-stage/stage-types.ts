/**
 * Verify stage types
 *
 * The fixed list of post-verify stages, their results, the payloads recorded on
 * TimelineEvent and the value each stage shows in the UI. Not responsible for
 * writing or reading the records.
 */
import type { LandingMode } from './delivery-table';

/** Stages between a saved verify.md and the published PR, in pipeline order. */
export const VERIFY_STAGES = [
  'diff_review',
  'pre_save_check',
  'local_commit',
  'harness_sync',
  'verification_gate',
  'base_sync',
  'base_sync_gate',
  'reverification_gate',
  'push',
  'pr_creation',
] as const;

export type VerifyStage = (typeof VERIFY_STAGES)[number];

export type VerifyStageResult =
  | 'passed'
  | 'failed'
  | 'stopped'
  | 'held'
  | 'skipped'
  | 'interrupted'
  /** Went through although nobody read the diff; never the same as passed. */
  | 'unreviewed';

/** What the UI shows while a stage runs. */
export type VerifyStageDisplay = 'pending' | 'checking' | 'syncing' | 'publishing';

export const STAGE_DISPLAY: Record<VerifyStage, VerifyStageDisplay> = {
  diff_review: 'pending',
  pre_save_check: 'checking',
  local_commit: 'checking',
  harness_sync: 'checking',
  verification_gate: 'checking',
  base_sync: 'syncing',
  base_sync_gate: 'syncing',
  reverification_gate: 'syncing',
  push: 'publishing',
  pr_creation: 'publishing',
};

/** Stages that run the heavy gate and therefore record `gate`. */
export const GATE_STAGES: ReadonlySet<VerifyStage> = new Set<VerifyStage>([
  'verification_gate',
  'base_sync_gate',
  'reverification_gate',
]);

export const STAGE_STARTED_EVENT = 'verify_stage_started';
export const STAGE_FINISHED_EVENT = 'verify_stage_finished';
/** One publication of a run is over: the only evidence a run can be 完了. */
export const STAGES_SETTLED_EVENT = 'verify_stages_settled';

export type VerifySettleOutcome = 'passed' | 'failed' | 'stopped' | 'held' | 'interrupted';

export interface StageStartedPayload {
  taskId: number;
  stage: VerifyStage;
  stageRunId: string;
  instanceId: string;
  startedAt: string;
  /** Verifier execution the stage belongs to; null when it cannot be told. */
  executionId?: number | null;
  /** The publication the stage ran in; absent in old records. */
  publicationId?: string;
}

export interface StageFinishedPayload {
  taskId: number;
  stage: VerifyStage;
  stageRunId: string;
  result: VerifyStageResult;
  /** Null for an interrupted stage: when it ended is unknown. */
  durationMs: number | null;
  reason: string | null;
  gate?: 'reused' | 'ran';
  reusedFromRunId?: string;
  executionId?: number | null;
  publicationId?: string;
}

export interface StagesSettledPayload {
  taskId: number;
  executionId: number | null;
  outcome: VerifySettleOutcome;
  reason: string | null;
  /** How the work was delivered, from what actually took effect. Absent in old records. */
  delivery?: LandingMode;
  /** The publication this record ends; absent in old records. */
  publicationId?: string;
}

/** Whether a verifier run may be called 完了 (completion-verdict.ts). */
export interface VerifyCompletion {
  executionId: number | null;
  state: 'done' | 'stopped' | 'checking';
  /** Work for the run is still going in this process. */
  live: boolean;
  /** False when the records could not be read. */
  readable: boolean;
  stop: VerifyStop | null;
}

/** How a stage's work ended, as classified by the caller. */
export interface StageEnd {
  result: VerifyStageResult;
  reason?: string | null;
  reusedFromRunId?: string;
}

/** One stage run as served to the UI. */
export interface VerifyStageRow {
  stage: VerifyStage;
  stageRunId: string;
  startedAt: string;
  /** Null while the stage is running. */
  result: VerifyStageResult | null;
  durationMs: number | null;
  reason: string | null;
  gate?: 'reused' | 'ran';
}

/** The stage a task stopped in, when the last finished stage did not go through. */
export interface VerifyStop {
  stage: VerifyStage;
  result: 'failed' | 'stopped' | 'held' | 'interrupted';
  reason: string | null;
}

/**
 * @param taskId - Task id / タスクID
 * @returns The correlation id shared by the task's stage records / 相関ID
 */
export function stageCorrelationId(taskId: number): string {
  return `task-${taskId}`;
}
