/**
 * executionPollVerifyStages
 *
 * Turns the post-verify stages in an execution-status response into fixed-form
 * `[VerifyStage] …` log lines and picks the closing text of a verifier run.
 * Not responsible for wording them (utils/log-patterns/verify-stage-patterns).
 */

import { type ExecutionStreamState, trimLogs } from './execution-stream-types';

/** One stage run as served by the execution-status endpoint. */
export interface VerifyStageRow {
  stage: string;
  stageRunId: string;
  startedAt: string;
  /** Null while the stage is running. */
  result: 'passed' | 'failed' | 'stopped' | 'held' | 'skipped' | 'interrupted' | null;
  durationMs: number | null;
  reason: string | null;
  gate?: 'reused' | 'ran';
}

function readRows(data: Record<string, unknown>): VerifyStageRow[] {
  return Array.isArray(data.verifyStages) ? (data.verifyStages as VerifyStageRow[]) : [];
}

// A line break inside a reason would split the marker into two log lines.
const oneLine = (text: string | null) => (text ?? '').replace(/[\r\n]+/g, ' ');

/**
 * Hidden line that makes the verifier's own result read as 「検証役の実行が終了」
 * rather than 「実行完了」 (log-verifier-result).
 */
export const VERIFIER_RUN_MARKER = '[VerifyStage] verifier-run';

const SUCCESS_RESULT = /^\[Result:\s*(completed|success)\b/;

/** Whether the last run in the log shows a success result nothing rewords yet. */
function lastRunNeedsMarker(logs: string[]): boolean {
  const lines = logs.flatMap((entry) => entry.split('\n'));
  let hasResult = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('[VerifyStage] ')) return false;
    if (SUCCESS_RESULT.test(lines[i])) hasResult = true;
    if (/\bStarting execution\b/.test(lines[i])) break;
  }
  return hasResult;
}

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
 * Appends the stage lines the log does not have yet. While a verifier run is
 * still busy, its printed result is also marked — the stages may not have
 * arrived yet, or could not be read.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @param firstResponse - No run has been followed yet / まだどの実行も追っていない回
 * @returns State updater, or null when there can be nothing to add / 追加がなければnull
 */
export function appendVerifyStageLines(
  data: Record<string, unknown>,
  firstResponse = false,
): ((prev: ExecutionStreamState) => ExecutionStreamState) | null {
  const stageLines = verifyStageMarkerLines(readRows(data));
  const output = typeof data.output === 'string' ? data.output : '';
  // A result is this run's only when the response carries it, or when it sits in
  // the log restored before the first poll. Looking back on any later poll would
  // reword an earlier run's result.
  const carriesResult = output.split('\n').some((line) => SUCCESS_RESULT.test(line));
  const restoredLog = firstResponse && (output !== '' || Number(data.outputLength) > 0);
  const busy =
    data.sessionMode === 'workflow-verifier' &&
    data.executionStatus === 'running' &&
    (carriesResult || restoredLog);
  if (stageLines.length === 0 && !busy) return null;
  return (prev) => {
    const seen = new Set(prev.logs.flatMap((entry) => entry.split('\n')));
    const fresh = stageLines.filter((line) => !seen.has(line));
    // Not deduplicated against the whole log: every verifier run needs its own.
    if (busy && fresh.length === 0 && lastRunNeedsMarker(prev.logs)) {
      fresh.push(VERIFIER_RUN_MARKER);
    }
    if (fresh.length === 0) return prev;
    return { ...prev, logs: trimLogs([...prev.logs, `${fresh.join('\n')}\n`]) };
  };
}

const wentThrough = (row: VerifyStageRow) => row.result === 'passed' || row.result === 'skipped';
const endedAt = (row: VerifyStageRow) => Date.parse(row.startedAt) + (row.durationMs ?? 0);

/** The stage that ended last; stages nest, so start order alone is not enough. */
function lastEnded(rows: VerifyStageRow[]): VerifyStageRow | undefined {
  let last: VerifyStageRow | undefined;
  for (const row of rows) {
    if (!row.result) continue;
    if (!last || endedAt(row) > endedAt(last)) last = row;
    // Same millisecond: a stop must not be hidden by a stage that went through.
    else if (endedAt(row) === endedAt(last) && wentThrough(last)) last = row;
  }
  return last;
}

/**
 * The closing log text of a verifier run that recorded stages.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @param completedText - The plain completion line / 通常の完了文
 * @returns The text, or null to keep the phase's usual message / 段がなければnull
 */
export function verifyCompletionText(
  data: Record<string, unknown>,
  completedText: string,
): string | null {
  const rows = readRows(data);
  if (data.sessionMode !== 'workflow-verifier' || rows.length === 0) return null;
  const last = lastEnded(rows);
  if (last && !wentThrough(last)) {
    return (
      `\n[VerifyStage] stopped stage=${last.stage} result=${last.result}` +
      ` reason=${oneLine(last.reason)}\n`
    );
  }
  const published = rows.some((r) => r.stage === 'pr_creation' && r.result === 'passed');
  const awaitingCi = published && data.workflowStatus !== 'completed';
  return `\n${completedText}\n${awaitingCi ? '[VerifyStage] awaiting-ci\n' : ''}`;
}
