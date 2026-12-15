/**
 * verification-job-record
 *
 * Shapes of a self-verification job's TimelineEvent payloads and the pure
 * derivation of its state from them. Split out of verification-job-store.ts
 * (300-line limit, task 1583); does not read or write events and does not
 * import the store, so the store can re-export these types without a cycle.
 */
import type { CommandEvidence } from '../agents/verification/command-evidence';
import { snapshotCheckTiming, type CheckTimingReport } from '../agents/verification/check-timing';
import type { VerificationCheck } from '../agents/verification/automated-verifier';
import type { SelfReviewResult } from './self-check/self-review-runner';
import type { ContentSnapshot } from './implementation-summary/verification-view/content-snapshot';

/** Why a completed job could not be confirmed (task 1583). */
export type UnverifiableReason = 'inputs_changed' | 'fingerprint_unavailable';

/** Fields that tell the machine-check verdict apart from whether the run was confirmed. */
export interface MachineCheckFields {
  /** Set only when `unverifiable` is true. */
  unverifiableReason?: UnverifiableReason;
  /** The gate's own verdict, recorded even when the run is unconfirmed. */
  machineChecksOk?: boolean;
  /** Names of the checks with `ok:false` (including checks that could not run). */
  failedCheckNames?: string[];
}

/** Derived state of a verification job, ready for the GET status handler to shape into a response. */
export interface VerificationJobRecord extends MachineCheckFields {
  runId: string;
  taskId: number;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAt: string;
  finishedAt?: string;
  ok?: boolean;
  unverifiable?: boolean;
  checks?: VerificationCheck[];
  summary?: unknown;
  markdown?: string;
  error?: string;
  durationMs?: number;
  operation?: string;
  worktreePath?: string;
  revision?: string | null;
  contentSnapshot?: ContentSnapshot | null;
  /** Files the task changed when the run started; absent when not counted. */
  changedFileCount?: number;
  commands?: CommandEvidence[];
  changedFiles?: string[];
  fingerprintAtFinish?: string | null;
  selfReview?: SelfReviewResult;
  /** Per-check durations and concurrency (task 1804); absent for older jobs. */
  checkTiming?: CheckTimingReport;
  /** Environment the verdict was measured in (task 1848); null when unidentified. */
  environmentId?: string | null;
  /** Hash per environment component (task 1886); absent for older jobs. */
  environmentParts?: Record<string, string> | null;
  /** Earlier pass on the same code that was not reused, and the components that differed. */
  environmentMismatch?: { runId: string; differing: string[] };
  /** Criteria the run was measured against (task 1794); absent for older jobs. */
  acceptanceCriteria?: string[];
  /** Run whose result this job records instead of its own measurement. */
  reusedFromRunId?: string;
}

/** Payload of `verification_job_started`. */
export interface StartPayload {
  runId: string;
  taskId: number;
  fingerprint: string | null;
  processInstanceId: string;
  executionCodeVersion: string;
  startedAt: string;
  operation?: string;
  worktreePath?: string;
  revision?: string | null;
  contentSnapshot?: ContentSnapshot | null;
  /** Kept on the start event: an interrupted run has no finish event. */
  changedFileCount?: number;
}

/** Payload of `verification_job_finished`. */
export interface FinishPayload extends MachineCheckFields {
  runId: string;
  taskId: number;
  status: 'completed' | 'failed';
  ok?: boolean;
  unverifiable?: boolean;
  checks?: VerificationCheck[];
  summary?: unknown;
  markdown?: string;
  error?: string;
  finishedAt: string;
  durationMs?: number;
  fingerprintAtFinish?: string | null;
  commands?: CommandEvidence[];
  changedFiles?: string[];
  selfReview?: SelfReviewResult;
  checkTiming?: CheckTimingReport;
  /** Set when this job recorded another run on the same code instead of running the gate. */
  reusedFromRunId?: string;
  environmentId?: string | null;
  environmentParts?: Record<string, string> | null;
  environmentMismatch?: { runId: string; differing: string[] };
  acceptanceCriteria?: string[];
}

/**
 * Passed/failed counts over the checks that actually ran.
 *
 * @param checks - Gate checks / 検査の結果
 * @returns Counts / 件数
 */
export function countChecks(checks: Pick<VerificationCheck, 'ran' | 'ok'>[]): {
  passed: number;
  failed: number;
} {
  return {
    passed: checks.filter((c) => c.ran && c.ok).length,
    failed: checks.filter((c) => c.ran && !c.ok).length,
  };
}

/**
 * Names of the failed checks that decide the verdict, deduplicated in order.
 *
 * @param checks - Gate checks / 検査の結果
 * @returns Names of the failed hard checks / 判定を左右する落ちた検査の名前
 */
export function failedCheckNamesOf(
  checks: readonly Pick<VerificationCheck, 'name' | 'ok' | 'advisory'>[],
): string[] {
  // NOTE: Mirrors computeOverallOk (automated-verifier.ts) — 'scope', 'acceptance'
  // and advisory-marked checks never decide the verdict. Listing them made the
  // self-check hand-off hold an ok:true run on the advisory scope check (1575,
  // 2026-11-29). Not imported: that module is heavy for this pure record file.
  // verification-job-record.failed-names.test.ts pins the two rules together.
  const hard = checks.filter((c) => c.name !== 'scope' && c.name !== 'acceptance' && !c.advisory);
  return [...new Set(hard.filter((c) => c.ok === false).map((c) => c.name))];
}

/**
 * Derive `running`/`completed`/`failed`/`interrupted` from a job's start row
 * and (if any) finish row. Never mutates either row.
 *
 * @param taskId - Task / タスクID
 * @param runId - Job id / ジョブID
 * @param start - Start payload / 開始イベント
 * @param finish - Finish payload, or null / 終了イベント（無ければ null）
 * @param proc - This process's id and the stale-running threshold / プロセスIDと滞留の閾値
 * @returns Derived record / 導出した状態
 */
export function deriveRecord(
  taskId: number,
  runId: string,
  start: StartPayload,
  finish: FinishPayload | null,
  proc: { processInstanceId: string; staleRunningMs: number },
): VerificationJobRecord {
  if (finish) {
    return {
      runId,
      taskId,
      status: finish.status,
      startedAt: start.startedAt,
      finishedAt: finish.finishedAt,
      ok: finish.ok,
      unverifiable: finish.unverifiable,
      unverifiableReason: finish.unverifiableReason,
      machineChecksOk: finish.machineChecksOk,
      failedCheckNames: finish.failedCheckNames,
      checks: finish.checks,
      summary: finish.summary,
      markdown: finish.markdown,
      error: finish.error,
      durationMs: finish.durationMs,
      operation: start.operation,
      worktreePath: start.worktreePath,
      revision: start.revision,
      contentSnapshot: start.contentSnapshot,
      changedFileCount: start.changedFileCount,
      commands: finish.commands,
      changedFiles: finish.changedFiles,
      fingerprintAtFinish: finish.fingerprintAtFinish,
      selfReview: finish.selfReview,
      checkTiming: finish.checkTiming,
      environmentId: finish.environmentId,
      environmentParts: finish.environmentParts,
      environmentMismatch: finish.environmentMismatch,
      acceptanceCriteria: finish.acceptanceCriteria,
      reusedFromRunId: finish.reusedFromRunId,
    };
  }
  const startedAtMs = new Date(start.startedAt).getTime();
  const isStale = !Number.isFinite(startedAtMs) || Date.now() - startedAtMs >= proc.staleRunningMs;
  const isSameProcess = start.processInstanceId === proc.processInstanceId;
  return {
    runId,
    taskId,
    status: isSameProcess && !isStale ? 'running' : 'interrupted',
    startedAt: start.startedAt,
    operation: start.operation,
    worktreePath: start.worktreePath,
    revision: start.revision,
    contentSnapshot: start.contentSnapshot,
    changedFileCount: start.changedFileCount,
  };
}

/** Outcome of a completed background verification run, persisted as the finish event. */
export interface VerificationJobOutcome extends MachineCheckFields {
  status: 'completed' | 'failed';
  ok?: boolean;
  unverifiable?: boolean;
  checks?: VerificationCheck[];
  summary?: unknown;
  markdown?: string;
  error?: string;
  durationMs?: number;
  fingerprintAtFinish?: string | null;
  /** Actual observed subprocess outcomes, independent of the gate verdict. */
  commands?: CommandEvidence[];
  /** 後段の見落としに引き継ぐ、設定・文書・削除を含む全変更パス。 */
  changedFiles?: string[];
  /** Advisory self-review (task 1583); never part of `ok`. */
  selfReview?: SelfReviewResult;
  /** Diagnostic breakdown (task 1804); never part of `ok`. */
  checkTiming?: CheckTimingReport;
  /** Run on the same code whose result this job records (not a measurement of its own). */
  reusedFromRunId?: string;
  /** Unchanged environment id across the run; reuse requires it to match. */
  environmentId?: string | null;
  environmentParts?: Record<string, string> | null;
  environmentMismatch?: { runId: string; differing: string[] };
  /** Never truncated: the claim template numbers its rows by position. */
  acceptanceCriteria?: string[];
}

const MAX_CHECK_DETAILS_CHARS = 4_000;
const MAX_MARKDOWN_CHARS = 8_000;
const MAX_CHANGED_FILES = 200;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…(truncated)` : text;
}

/**
 * The finish payload persisted for an outcome (texts truncated, lists capped).
 *
 * @param taskId - Task / タスクID
 * @param runId - Job id / ジョブID
 * @param outcome - Terminal result / 終了時の結果
 * @param finishedAt - ISO timestamp / 終了時刻
 * @returns Payload for `verification_job_finished` / 終了イベントの本文
 */
export function buildFinishPayload(
  taskId: number,
  runId: string,
  outcome: VerificationJobOutcome,
  finishedAt: string,
): FinishPayload {
  return {
    runId,
    taskId,
    status: outcome.status,
    ok: outcome.ok,
    unverifiable: outcome.unverifiable,
    unverifiableReason: outcome.unverifiableReason,
    machineChecksOk: outcome.machineChecksOk,
    failedCheckNames: outcome.failedCheckNames,
    checks: outcome.checks?.map((check) => ({
      ...check,
      details: truncate(check.details, MAX_CHECK_DETAILS_CHARS),
    })),
    summary: outcome.summary,
    markdown:
      outcome.markdown !== undefined ? truncate(outcome.markdown, MAX_MARKDOWN_CHARS) : undefined,
    error: outcome.error,
    finishedAt,
    durationMs: outcome.durationMs,
    fingerprintAtFinish: outcome.fingerprintAtFinish,
    commands: outcome.commands,
    changedFiles: outcome.changedFiles?.slice(0, MAX_CHANGED_FILES),
    selfReview: outcome.selfReview,
    checkTiming: outcome.checkTiming && snapshotCheckTiming(outcome.checkTiming),
    reusedFromRunId: outcome.reusedFromRunId,
    environmentId: outcome.environmentId,
    environmentParts: outcome.environmentParts,
    environmentMismatch: outcome.environmentMismatch,
    acceptanceCriteria: outcome.acceptanceCriteria,
  };
}
