/**
 * phase-timeline/run-log/useVerifyStageLines
 *
 * The lines the stored log of a verifier iteration does not have: its post-verify
 * stages and where the run stands according to the server's verdict. Not
 * responsible for judging completion (backend) or wording (log-patterns).
 */
import { useEffect, useMemo, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { IDLE_POLL_LIMIT } from '../../../hooks/execution-poll-verifier-completion';
import {
  readRows,
  readVerdict,
  verdictLines,
  verifierRunLine,
  verifyStageMarkerLines,
} from '../../../hooks/execution-poll-verify-stages';
import type { PhaseIteration } from '../../../hooks/usePhaseTimeline';

const RETRY_MS = 2000;
// Past the end of any output: only the status and the stages are wanted.
const NO_OUTPUT = Number.MAX_SAFE_INTEGER;
const BUSY = new Set(['running', 'pending', 'waiting_for_input']);

interface Snapshot {
  key: string;
  data: Record<string, unknown>;
}

// The response describes the task's latest run; stages and verdict are of the one asked for.
const asRun = (data: Record<string, unknown>, executionId: number) => ({ ...data, executionId });

/** Whether another read could still change what is shown, and if it is bounded. */
function pollAgain(data: Record<string, unknown>, executionId: number, idle: number): boolean {
  const verdict = readVerdict(asRun(data, executionId));
  if (verdict.state !== 'checking') return false;
  const running = data.executionId === executionId && BUSY.has(String(data.executionStatus));
  return running || verdict.live || !verdict.readable || idle < IDLE_POLL_LIMIT;
}

function linesFor(data: Record<string, unknown>, executionId: number, failed: boolean): string[] {
  const run = asRun(data, executionId);
  const proven =
    (data.verifyCompletion as { executionId?: unknown } | null | undefined)?.executionId ===
    executionId;
  const stages = proven ? verifyStageMarkerLines(readRows(run)) : [];
  // NOTE: 完了前の検査中 names the work AFTER the verifier. While the verifier's own
  // run is still busy and no stage has started, saying it reads as "verification
  // is over" when it is not (reported on task 1799, 2026-12-08).
  const verifying =
    stages.length === 0 &&
    data.executionId === executionId &&
    BUSY.has(String(data.executionStatus));
  const closing = verdictLines(run).filter(
    // A failed iteration is not being checked any more.
    (line) => !((failed || verifying) && line.startsWith('[VerifyStage] checking')),
  );
  return [verifierRunLine(executionId), ...stages, ...closing];
}

/**
 * The verifier's own run of a round. A round also lists its diff-review juror
 * runs, which start later; the post-verify stages are recorded against the
 * verifier, so asking about the latest id found nothing (task 1863, 2026-12-09).
 *
 * @param iteration - The shown iteration / 表示中の反復
 * @returns The latest run that is not a juror's; the latest of all without labels / 検証役の実行ID
 */
export function verifierExecutionId(iteration: PhaseIteration): number {
  const jurors = new Set(
    (iteration.runs ?? []).filter((run) => run.review).map((run) => run.executionId),
  );
  const own = iteration.executionIds.filter((id) => !jurors.has(id));
  return Math.max(0, ...(own.length > 0 ? own : iteration.executionIds));
}

/**
 * @param taskId - Task of a verifier iteration, null for other phases / 対象でなければnull
 * @param iteration - The shown iteration / 表示中の反復
 * @returns Lines to add after the stored log / 保存ログの後に足す行
 */
export function useVerifyStageLines(taskId: number | null, iteration: PhaseIteration): string[] {
  const executionId = verifierExecutionId(iteration);
  const failed = iteration.status === 'failed';
  const key = `${taskId}:${executionId}`;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);

  useEffect(() => {
    if (taskId === null) return;
    let cancelled = false;
    let idle = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      // Unreadable is not finished: keep the last snapshot and ask again.
      let again = true;
      try {
        const res = await fetch(
          `${API_BASE_URL}/tasks/${taskId}/execution-status?outputOffset=${NO_OUTPUT}&verifyExecutionId=${executionId}`,
        );
        if (res.ok) {
          const data = (await res.json()) as Record<string, unknown>;
          if (cancelled) return;
          setSnapshot({ key, data });
          again = pollAgain(data, executionId, ++idle);
        }
      } catch {
        // Same as above.
      }
      if (!cancelled && again) timer = setTimeout(() => void read(), RETRY_MS);
    };
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [taskId, executionId, key, iteration.status, iteration.logLineCount]);

  return useMemo(() => {
    if (taskId === null) return [];
    // Not read yet is the same as nothing proven.
    return linesFor(snapshot?.key === key ? snapshot.data : {}, executionId, failed);
  }, [taskId, executionId, key, failed, snapshot]);
}

const REVIEW_START = /^\[VerifyStage\] start stage=diff_review\b/;

/**
 * @param logs - Log entries, possibly several lines each / ログの配列
 * @param extra - Lines to add / 足す行
 * @param firstJuror - Divider of the first juror run, if the log has one / 最初の審査員の区切り行
 * @returns The log plus the lines it does not already have: the diff review's
 *   start goes above its jurors, the rest after the log / 重複を除いた連結
 */
export function appendMissingLines(
  logs: string[],
  extra: string[],
  firstJuror: string | null = null,
): string[] {
  if (extra.length === 0) return logs;
  const seen = new Set(logs.flatMap((entry) => entry.split('\n')));
  const missing = extra.filter((line) => !seen.has(line));
  const at = firstJuror === null ? -1 : logs.indexOf(firstJuror);
  const start = missing.findIndex((line) => REVIEW_START.test(line));
  // The jurors' verdicts are what the review did, so 開始 reads above them.
  if (at < 0 || start < 0) return [...logs, ...missing];
  return [
    ...logs.slice(0, at),
    ...missing.slice(0, start + 1),
    ...logs.slice(at),
    ...missing.slice(start + 1),
  ];
}
