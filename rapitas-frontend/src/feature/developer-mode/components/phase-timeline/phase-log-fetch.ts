/**
 * phase-timeline/phase-log-fetch
 *
 * Reads one execution's stored log lines for the phase log pane. Split out of
 * PhaseTabPane (file-size limit); does not transform or render the lines.
 */
import { API_BASE_URL } from '@/utils/api';

interface ExecutionLogEntryRow {
  logChunk: string;
}

/**
 * Stored log lines of one execution, oldest first.
 *
 * @param executionId - Execution to read / 実行ID
 * @returns Lines split from the stored chunks / 行の配列
 * @throws {Error} When the request fails or the response is malformed / 取得に失敗したとき
 */
export async function fetchExecutionLogLines(executionId: number): Promise<string[]> {
  const res = await fetch(`${API_BASE_URL}/agents/executions/${executionId}/logs?limit=2000`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { success: boolean; logs?: ExecutionLogEntryRow[] };
  if (!data.success || !data.logs) throw new Error('malformed response');
  return data.logs.flatMap((l) => l.logChunk.split('\n'));
}
