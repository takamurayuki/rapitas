/**
 * code-change-record/iteration-code-change
 *
 * Folds the per-execution code-change records into one verdict per timeline
 * round (iteration). Reads rows the caller already loaded; no database access.
 */
import { REVIEW_COST_COMMAND } from '../../agents/review-cost-rows';
// NOTE: not './index' — the barrel also loads the writing side and its logger.
import { readCodeChange, type CodeChange } from './code-change-record';

/** What a round did to the code. */
export type IterationCodeChange = CodeChange['kind'];

/** The columns of an execution row the classification reads. */
export interface IterationExecutionRow {
  command: string;
  artifacts: string | null;
  executionTimeMs: number | null;
}

/**
 * Classify one round: changed if any run changed code, otherwise unknown if any
 * run could not be measured, otherwise unchanged — so a missed measurement
 * never reads as zero changes.
 *
 * @param executionIds - Runs of the round / 周回の実行ID
 * @param rowsById - Execution rows by id / IDごとの実行行
 * @returns changed / unchanged / unknown (also when no implementer run remains) / 周回の分類
 */
export function classifyIterationCodeChange(
  executionIds: readonly number[],
  rowsById: ReadonlyMap<number, IterationExecutionRow>,
): IterationCodeChange {
  const kinds = executionIds.flatMap((id): IterationCodeChange[] => {
    const row = rowsById.get(id);
    if (!row) return ['unknown'];
    // A diff-review cost row is not an implementer run and carries no record.
    return row.command === REVIEW_COST_COMMAND ? [] : [readCodeChange(row).kind];
  });
  if (kinds.includes('changed')) return 'changed';
  if (kinds.length === 0 || kinds.includes('unknown')) return 'unknown';
  return 'unchanged';
}
