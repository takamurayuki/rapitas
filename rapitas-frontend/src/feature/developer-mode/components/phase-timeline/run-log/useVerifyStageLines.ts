/**
 * phase-timeline/run-log/useVerifyStageLines
 *
 * The lines the stored log of the latest verifier run does not have: its
 * post-verify stages from execution-status and, once they are all over, the
 * closing line. Not responsible for wording them (log-patterns).
 */
import { useEffect, useMemo, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import {
  VERIFIER_RUN_MARKER,
  verifyCompletionText,
  verifyStageMarkerLines,
  type VerifyStageRow,
} from '../../../hooks/execution-poll-verify-stages';
import type { PhaseIteration } from '../../../hooks/usePhaseTimeline';

const RETRY_MS = 2000;
// Past the end of any output: only the status and the stages are wanted.
const NO_OUTPUT = Number.MAX_SAFE_INTEGER;
const BUSY = new Set(['running', 'pending', 'waiting_for_input']);
const DONE_LINE = '[VerifyStage] done';

interface Snapshot {
  key: string;
  data: Record<string, unknown>;
}

function linesFor(data: Record<string, unknown>, executionIds: number[]): string[] {
  // The endpoint reports the task's latest run; another one means ours is long over.
  if (!executionIds.includes(data.executionId as number)) return [];
  const rows = Array.isArray(data.verifyStages) ? (data.verifyStages as VerifyStageRow[]) : [];
  const stageLines = verifyStageMarkerLines(rows);
  if (BUSY.has(String(data.executionStatus))) return [VERIFIER_RUN_MARKER, ...stageLines];
  const closing = verifyCompletionText(data, DONE_LINE)?.split('\n').filter(Boolean);
  if (!closing) return [];
  // A failed or cancelled run may name its stop, never 完了.
  const falseDone = closing.includes(DONE_LINE) && data.executionStatus !== 'completed';
  return falseDone ? stageLines : [...stageLines, ...closing];
}

/**
 * @param taskId - Task of the latest verifier iteration, null elsewhere / 対象でなければnull
 * @param iteration - The shown iteration / 表示中の反復
 * @returns Lines to add after the stored log / 保存ログの後に足す行
 */
export function useVerifyStageLines(taskId: number | null, iteration: PhaseIteration): string[] {
  const idsKey = iteration.executionIds.join(',');
  const key = `${taskId}:${idsKey}`;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);

  useEffect(() => {
    if (taskId === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      let busy = true;
      try {
        const res = await fetch(
          `${API_BASE_URL}/tasks/${taskId}/execution-status?outputOffset=${NO_OUTPUT}`,
        );
        if (res.ok) {
          const data = (await res.json()) as Record<string, unknown>;
          if (cancelled) return;
          setSnapshot({ key, data });
          busy = BUSY.has(String(data.executionStatus));
        }
      } catch {
        // Unreadable is not finished: keep the last snapshot and ask again.
      }
      if (!cancelled && busy) timer = setTimeout(() => void read(), RETRY_MS);
    };
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [taskId, key, iteration.status, iteration.logLineCount]);

  return useMemo(() => {
    if (taskId === null) return [];
    // Not read yet: claim nothing about completion.
    if (snapshot?.key !== key) return [VERIFIER_RUN_MARKER];
    return linesFor(snapshot.data, idsKey.split(',').map(Number));
  }, [taskId, key, idsKey, snapshot]);
}

/**
 * @param logs - Log entries, possibly several lines each / ログの配列
 * @param extra - Lines to add / 足す行
 * @returns The log followed by the lines it does not already have / 重複を除いた連結
 */
export function appendMissingLines(logs: string[], extra: string[]): string[] {
  if (extra.length === 0) return logs;
  const seen = new Set(logs.flatMap((entry) => entry.split('\n')));
  return [...logs, ...extra.filter((line) => !seen.has(line))];
}
