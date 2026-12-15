/**
 * task-iteration-budget-active-clock
 *
 * The iteration budget's TIME axis: how long a task's executions actually
 * worked, so waits between or inside executions (dependencies, parked slots,
 * unanswered questions, interruptions) never consume the time budget (task
 * 1774: ten minutes of work halted as 37 hours). Pure and import-free; not
 * responsible for reading rows or segments, nor for the other axes.
 */

/** The columns of an execution row the time axis needs. */
export interface TimedExecutionRow {
  id: number;
  status: string;
  startedAtMs: number | null;
  completedAtMs: number | null;
  heartbeatAtMs: number | null;
  executionTimeMs: number | null;
}

/**
 * An uninterrupted stretch begun on an already used row (resume, continuation,
 * or a heartbeat gap).
 */
export interface ExecutionSegment {
  /** When this stretch began. */
  segmentStartMs: number;
  /** Work done on the row before this stretch. */
  carriedMs: number;
  /** executionTimeMs the row held when the stretch began. */
  baseMs: number;
}

const isRunning = (row: TimedExecutionRow) => row.status === 'running' || row.status === 'pending';
const span = (fromMs: number, toMs: number) => Math.max(0, toMs - fromMs);

/** Where an unrecorded stretch of the row ends; null when nothing says. */
function endOfRow(row: TimedExecutionRow, nowMs: number): number | null {
  if (isRunning(row)) return row.heartbeatAtMs ?? nowMs;
  // The earlier of the two: a sweeper stamps completedAt when it notices, not when the run died.
  const ends = [row.completedAtMs, row.heartbeatAtMs].filter((v): v is number => v !== null);
  return ends.length > 0 ? Math.min(...ends) : null;
}

/**
 * Time one execution row has actually worked.
 *
 * @param row - Execution row / 実行行
 * @param segments - The row's recorded stretches, oldest first / 記録済み区間（開始順）
 * @param nowMs - Current time (ms) / 現在時刻
 * @returns Worked time (ms) / 作業時間
 */
export function executionWorkedMs(
  row: TimedExecutionRow,
  segments: ReadonlyArray<ExecutionSegment>,
  nowMs: number,
): number {
  // Only the latest stretch matters: its carriedMs already holds the earlier ones.
  const segment = segments[segments.length - 1];
  const recorded = row.executionTimeMs ?? 0;
  if (!segment) {
    if (recorded > 0) return recorded;
    const end = endOfRow(row, nowMs);
    return row.startedAtMs === null || end === null ? 0 : span(row.startedAtMs, end);
  }
  if (row.startedAtMs === null) return segment.carriedMs;
  if (recorded > segment.baseMs) {
    // This stretch is already in executionTimeMs. The cap covers the failure path,
    // which fills the column with the wall span including the earlier wait.
    const cap = span(segment.segmentStartMs, row.completedAtMs ?? nowMs);
    return segment.carriedMs + Math.min(recorded - segment.baseMs, cap);
  }
  const end = endOfRow(row, nowMs);
  return segment.carriedMs + (end === null ? 0 : span(segment.segmentStartMs, end));
}

/** The part of a row that began before the window which falls inside it. */
function workedSinceWindow(
  row: TimedExecutionRow,
  segments: ReadonlyArray<ExecutionSegment>,
  nowMs: number,
  windowStartMs: number,
): number {
  const latest = segments[segments.length - 1];
  if (!latest) return 0;
  const worked = executionWorkedMs(row, segments, nowMs);
  const first = segments.find((s) => s.segmentStartMs >= windowStartMs);
  if (first) return Math.max(0, worked - first.carriedMs);
  const end = endOfRow(row, nowMs);
  if (end === null) return 0;
  return Math.max(0, Math.min(worked - latest.carriedMs, end - windowStartMs));
}

const startedInWindow = (row: TimedExecutionRow, windowStartMs: number) =>
  // A row with no startedAt is pending, not old.
  row.startedAtMs === null || row.startedAtMs >= windowStartMs;

/**
 * Time a task's executions worked inside the iteration window.
 *
 * @param rows - All of the task's execution rows / タスクの全実行行
 * @param segments - Recorded stretches per execution id / 実行IDごとの区間
 * @param nowMs - Current time (ms) / 現在時刻
 * @param windowStartMs - Iteration window start (ms) / 反復窓の起点
 * @returns Total worked time (ms) / 作業時間の合計
 */
export function totalWorkedMs(
  rows: ReadonlyArray<TimedExecutionRow>,
  segments: ReadonlyMap<number, ReadonlyArray<ExecutionSegment>>,
  nowMs: number,
  windowStartMs: number,
): number {
  return rows.reduce((sum, row) => {
    const own = segments.get(row.id) ?? [];
    return (
      sum +
      (startedInWindow(row, windowStartMs)
        ? executionWorkedMs(row, own, nowMs)
        : workedSinceWindow(row, own, nowMs, windowStartMs))
    );
  }, 0);
}

/**
 * Upper bound of {@link totalWorkedMs} from the row columns alone, so segments
 * (an unindexed read) are only fetched when the budget could be exceeded.
 *
 * @param rows - All of the task's execution rows / タスクの全実行行
 * @param nowMs - Current time (ms) / 現在時刻
 * @param windowStartMs - Iteration window start (ms) / 反復窓の起点
 * @returns Upper bound (ms) / 作業時間の上限値
 */
export function workedUpperBoundMs(
  rows: ReadonlyArray<TimedExecutionRow>,
  nowMs: number,
  windowStartMs: number,
): number {
  return rows.reduce((sum, row) => {
    const until = row.completedAtMs ?? nowMs;
    if (startedInWindow(row, windowStartMs)) {
      const wall = row.startedAtMs === null ? 0 : span(row.startedAtMs, until);
      return sum + Math.max(row.executionTimeMs ?? 0, wall);
    }
    const lastSign = Math.max(row.completedAtMs ?? 0, row.heartbeatAtMs ?? 0);
    if (lastSign <= windowStartMs) return sum;
    return sum + span(windowStartMs, Math.max(until, lastSign));
  }, 0);
}
