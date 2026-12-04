/**
 * code-change-record/code-change-record
 *
 * The `code_change` element of `AgentExecution.artifacts`: its shape, parsing,
 * and the changed / unchanged / unknown classification of a row. Not
 * responsible for writing it (code-change-segment does).
 */
const RECORD_TYPE = 'code_change';
const RECORD_VERSION = 1;

/** The persisted artifacts element. */
export interface CodeChangeRecord {
  type: typeof RECORD_TYPE;
  version: typeof RECORD_VERSION;
  /** Union of the paths changed by every measured segment. */
  changedFiles: string[];
  changedFileCount: number;
  /** Some segment could not be measured. */
  incomplete: boolean;
  /** The latest segment has not been closed. */
  open: boolean;
  /** Last queued log sequence number when the segment was closed (-1 = no log). */
  logSequence: number;
  /** `AgentExecution.executionTimeMs` seen when the record was written. */
  executionTimeMs: number | null;
}

/** What is known about an execution's code changes. */
export type CodeChange =
  | { kind: 'changed'; changedFileCount: number }
  | { kind: 'unchanged' }
  | { kind: 'unknown' };

/**
 * Parse the artifacts column into its elements.
 *
 * @param artifacts - Column value / artifacts 列の値
 * @returns Elements, or null when the value is not a JSON array / 配列でない場合は null
 */
export function parseArtifactItems(artifacts: string | null | undefined): unknown[] | null {
  if (!artifacts) return [];
  try {
    const parsed: unknown = JSON.parse(artifacts);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    // A broken value is reported as "not an array" so callers never overwrite it.
    return null;
  }
}

/**
 * Whether an artifacts element is a code_change element (of any shape).
 *
 * @param item - One artifacts element / artifacts の1要素
 * @returns True for code_change elements / code_change 要素なら true
 */
export function isCodeChangeItem(item: unknown): boolean {
  return typeof item === 'object' && item !== null && 'type' in item && item.type === RECORD_TYPE;
}

/**
 * The latest well-formed record among the elements.
 *
 * @param items - Parsed artifacts elements / 解析済みの要素
 * @returns The record, or null / 記録（なければ null）
 */
export function findCodeChangeRecord(items: unknown[]): CodeChangeRecord | null {
  const item = items.filter(isCodeChangeItem).pop() as Partial<CodeChangeRecord> | undefined;
  if (!item || item.version !== RECORD_VERSION) return null;
  const { changedFiles, incomplete, open, logSequence, executionTimeMs } = item;
  if (!Array.isArray(changedFiles) || !changedFiles.every((f) => typeof f === 'string'))
    return null;
  if (typeof incomplete !== 'boolean' || typeof open !== 'boolean') return null;
  if (typeof logSequence !== 'number') return null;
  if (executionTimeMs !== null && typeof executionTimeMs !== 'number') return null;
  return buildCodeChangeRecord({ changedFiles, incomplete, open, logSequence, executionTimeMs });
}

/**
 * Build a record; the count is always derived from the file list.
 *
 * @param fields - Record fields without the derived ones / 派生値を除く項目
 * @returns Complete record / 完成した記録
 */
export function buildCodeChangeRecord(
  fields: Omit<CodeChangeRecord, 'type' | 'version' | 'changedFileCount'>,
): CodeChangeRecord {
  return {
    type: RECORD_TYPE,
    version: RECORD_VERSION,
    ...fields,
    changedFileCount: fields.changedFiles.length,
  };
}

/**
 * Classify an execution row. "unchanged" is returned only when every segment was
 * measured and closed, so a missed measurement never reads as zero changes.
 *
 * @param row - `artifacts` and `executionTimeMs` of the same row / 同じ行の2列
 * @returns changed / unchanged / unknown / 変更あり・なし・不明
 */
export function readCodeChange(row: {
  artifacts: string | null | undefined;
  executionTimeMs: number | null | undefined;
}): CodeChange {
  const record = findCodeChangeRecord(parseArtifactItems(row.artifacts) ?? []);
  if (!record) return { kind: 'unknown' };
  if (record.changedFileCount > 0) {
    return { kind: 'changed', changedFileCount: record.changedFileCount };
  }
  // NOTE: a time mismatch means a result was saved after this record was written
  // (the process died before the segment could be closed).
  if (
    record.open ||
    record.incomplete ||
    record.executionTimeMs !== (row.executionTimeMs ?? null)
  ) {
    return { kind: 'unknown' };
  }
  return { kind: 'unchanged' };
}
