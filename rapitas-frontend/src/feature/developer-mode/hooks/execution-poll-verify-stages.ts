/**
 * executionPollVerifyStages
 *
 * Reads the server's completion verdict and turns a verifier run's stages into
 * fixed-form `[VerifyStage] …` log lines. Not responsible for judging
 * completion (the backend does) or wording the lines (log-patterns).
 */

import type { VerifyStage } from '@/types/verify-stage.types';
import { type ExecutionStreamState, trimLogs } from './execution-stream-types';

/** One stage run as served by the execution-status endpoint. */
export interface VerifyStageRow {
  stage: VerifyStage;
  stageRunId: string;
  startedAt: string;
  /** Null while the stage is running. */
  result:
    | 'passed'
    | 'failed'
    | 'stopped'
    | 'held'
    | 'skipped'
    | 'interrupted'
    | 'unreviewed'
    | null;
  durationMs: number | null;
  reason: string | null;
  gate?: 'reused' | 'ran';
}

/** Whether a verifier run may be called 完了, as judged by the backend. */
export interface VerifyVerdict {
  state: 'done' | 'stopped' | 'checking';
  live: boolean;
  readable: boolean;
  stop: { stage: VerifyStage; result: string; reason: string | null } | null;
}

type Update = (prev: ExecutionStreamState) => ExecutionStreamState;

const SUCCESS_RESULT = /^\[Result:\s*(completed|success)\b/;
const BOUNDARY = /^\[VerifyStage\] boundary\b/;

/** @returns Whether the payload describes a verifier run / 検証役の実行か */
export function isVerifierRun(data: Record<string, unknown>): boolean {
  return data.sessionMode === 'workflow-verifier';
}

/**
 * @param data - Raw status payload / 生のステータスレスポンス
 * @returns The verdict about this very execution; anything else is `checking` / この実行の判定
 */
export function readVerdict(data: Record<string, unknown>): VerifyVerdict {
  const verdict = data.verifyCompletion as
    | (VerifyVerdict & { executionId: number | null })
    | null
    | undefined;
  if (!verdict || verdict.executionId !== data.executionId) {
    return { state: 'checking', live: false, readable: true, stop: null };
  }
  return verdict;
}

/** @returns The payload's stage rows / 段の一覧 */
export function readRows(data: Record<string, unknown>): VerifyStageRow[] {
  return Array.isArray(data.verifyStages) ? (data.verifyStages as VerifyStageRow[]) : [];
}

/**
 * Checks passed and the PR exists, but CI and the merge are still ahead: the
 * task is in progress with nobody working on it.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @returns Whether the run only waits for CI / CI の結果待ちか
 */
export function isAwaitingCiRun(data: Record<string, unknown>): boolean {
  return (
    isVerifierRun(data) &&
    data.taskStatus === 'in-progress' &&
    data.workflowStatus === 'verify_done' &&
    readVerdict(data).state === 'done' &&
    readRows(data).some((r) => r.stage === 'pr_creation' && r.result === 'passed')
  );
}

/**
 * Hidden line that makes a verifier's own result read as 「検証役の実行が終了」
 * rather than 「実行完了」 (log-verifier-result).
 *
 * @param executionId - The run / 実行ID
 */
export function verifierRunLine(executionId: unknown): string {
  return `[VerifyStage] verifier-run exec=${executionId ?? '-'}`;
}

// A line break inside a reason would split the marker into two log lines.
const oneLine = (text: string | null) => (text ?? '').replace(/[\r\n]+/g, ' ');

/**
 * @param rows - Stage runs in start order / 開始順の段の一覧
 * @returns The fixed-form log lines; none without stages / 段の行
 */
export function verifyStageMarkerLines(rows: VerifyStageRow[]): string[] {
  if (rows.length === 0) return [];
  const lines = [`[VerifyStage] heading run=${rows[0].stageRunId}`];
  for (const row of rows) {
    lines.push(`[VerifyStage] start stage=${row.stage} run=${row.stageRunId}`);
    if (!row.result) continue;
    lines.push(
      `[VerifyStage] end stage=${row.stage} run=${row.stageRunId} result=${row.result}` +
        ` ms=${row.durationMs ?? '-'} gate=${row.gate ?? '-'}`,
    );
  }
  return lines;
}

/**
 * The lines that say where the run stands. Only a `done` verdict yields 完了.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @returns The closing lines / 締めの行
 */
export function verdictLines(data: Record<string, unknown>): string[] {
  const { state, stop } = readVerdict(data);
  const exec = `exec=${data.executionId ?? '-'}`;
  if (state === 'stopped' && stop) {
    return [
      `[VerifyStage] stopped ${exec} stage=${stop.stage} result=${stop.result}` +
        ` reason=${oneLine(stop.reason)}`,
    ];
  }
  if (state !== 'done') return [`[VerifyStage] checking ${exec}`];
  const published = readRows(data).some((r) => r.stage === 'pr_creation' && r.result === 'passed');
  const awaitingCi = published && data.workflowStatus !== 'completed';
  return [`[VerifyStage] done ${exec}`, ...(awaitingCi ? ['[VerifyStage] awaiting-ci'] : [])];
}

/**
 * @param logs - Log entries / ログの配列
 * @param lines - Lines to add / 足す行
 * @returns The log plus the lines it does not have yet; the same array when none / 重複なしの連結
 */
export function withNewLines(logs: string[], lines: string[]): string[] {
  const seen = new Set(logs.flatMap((entry) => entry.split('\n')));
  const fresh = lines.filter((line) => !seen.has(line));
  return fresh.length === 0 ? logs : trimLogs([...logs, `\n${fresh.join('\n')}\n`]);
}

const append =
  (build: (logs: string[]) => string[]): Update =>
  (prev) => {
    const logs = withNewLines(prev.logs, build(prev.logs));
    return logs === prev.logs ? prev : { ...prev, logs };
  };

/** Whether the run at the end of the log has printed a success result. */
function lastRunHasResult(logs: string[]): boolean {
  const lines = logs.flatMap((entry) => entry.split('\n'));
  for (let i = lines.length - 1; i >= 0 && !BOUNDARY.test(lines[i]); i--) {
    if (SUCCESS_RESULT.test(lines[i])) return true;
  }
  return false;
}

// Role of the run being followed, per poller (keyed by its execution-id ref).
const followedRole = new WeakMap<object, unknown>();

/**
 * A line separating a verifier run from its neighbour, so rewording one never
 * touches the other. Call before the response's output is appended.
 *
 * @param poller - Stable object identifying the poller / ポーラーの識別子
 * @param rolledOver - The response belongs to a new execution / 実行が切り替わった回
 * @param data - Raw status payload / 生のステータスレスポンス
 * @returns State updater, or null / 区切りの追加
 */
export function runBoundary(
  poller: object,
  rolledOver: boolean,
  data: Record<string, unknown>,
): Update | null {
  const previous = followedRole.get(poller);
  followedRole.set(poller, data.sessionMode);
  const verifierSide = isVerifierRun(data) || previous === 'workflow-verifier';
  if (!rolledOver || !verifierSide) return null;
  return append(() => [`[VerifyStage] boundary exec=${data.executionId ?? '-'}`]);
}

/**
 * Adds a verifier run's hidden mark and stages, and says 完了前の検査中 once its
 * result is in but nothing proves the run is complete.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @returns State updater, or null for other roles / 検証役以外はnull
 */
export function appendVerifyStageLines(data: Record<string, unknown>): Update | null {
  if (!isVerifierRun(data)) return null;
  const lines = [verifierRunLine(data.executionId), ...verifyStageMarkerLines(readRows(data))];
  const unproven = readVerdict(data).state === 'checking';
  return append((logs) =>
    unproven && lastRunHasResult(logs) ? [...lines, ...verdictLines(data)] : lines,
  );
}
