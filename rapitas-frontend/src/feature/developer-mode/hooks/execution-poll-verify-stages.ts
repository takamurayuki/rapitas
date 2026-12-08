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

function markerLines(rows: VerifyStageRow[]): string[] {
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
 * Appends the stage lines the log does not have yet.
 *
 * @param data - Raw status payload / 生のステータスレスポンス
 * @returns State updater, or null when the response carries no stages / 段がなければnull
 */
export function appendVerifyStageLines(
  data: Record<string, unknown>,
): ((prev: ExecutionStreamState) => ExecutionStreamState) | null {
  const lines = markerLines(readRows(data));
  if (lines.length === 0) return null;
  return (prev) => {
    const seen = new Set(prev.logs.flatMap((entry) => entry.split('\n')));
    const fresh = lines.filter((line) => !seen.has(line));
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
