/**
 * code-change-record/code-change-segment
 *
 * Writes the code-change record at the start and end of each run segment of an
 * execution, so that a resume keeps what earlier segments changed. Not
 * responsible for measuring the worktree (worktree-change-recorder does) or for
 * knowing the execution's role.
 */
import { createLogger } from '../../../config/logger';
import { NOT_TOOL_USAGE } from '../../agents/tool-usage-log';
import type { OutputHandlerContext } from '../../agents/orchestrator/execution-helpers-types';
import {
  buildCodeChangeRecord,
  findCodeChangeRecord,
  isCodeChangeItem,
  parseArtifactItems,
  type CodeChangeRecord,
} from './code-change-record';

const logger = createLogger('code-change-record');
const MAX_WRITE_ATTEMPTS = 3;

type Prisma = OutputHandlerContext['prisma'];

/** What the start of a run segment knew; handed back when the segment closes. */
export interface CodeChangeSegment {
  /** Record left by earlier segments, kept because saving the result drops it. */
  previous: CodeChangeRecord | null;
  /** An earlier segment (or this start) could not be measured. */
  incomplete: boolean;
  markerWritten: boolean;
}

interface ArtifactRow {
  artifacts: string | null;
  executionTimeMs: number | null;
}

const readRow = (prisma: Prisma, executionId: number): Promise<ArtifactRow | null> =>
  prisma.agentExecution.findUnique({
    where: { id: executionId },
    select: { artifacts: true, executionTimeMs: true },
  });

/** Retried because losing this read loses the earlier segments' paths. */
async function readRowWithRetry(prisma: Prisma, executionId: number): Promise<ArtifactRow | null> {
  for (let attempt = 1; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    try {
      return await readRow(prisma, executionId);
    } catch (e) {
      logger.warn({ err: e, executionId, attempt }, 'Retrying the code change record read');
    }
  }
  return readRow(prisma, executionId);
}

/**
 * Replace the code_change element with a compare-and-swap on the column, so a
 * concurrent result save is never overwritten with stale content.
 *
 * @param next - Record to store, null to remove it, undefined to write nothing
 * @returns Whether the column was written / 列を書き込めたか
 */
async function swapRecord(
  prisma: Prisma,
  executionId: number,
  next: (current: CodeChangeRecord | null, row: ArtifactRow) => CodeChangeRecord | null | undefined,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const row = await readRow(prisma, executionId);
    if (!row) return false;
    const items = parseArtifactItems(row.artifacts);
    if (!items) {
      logger.warn({ executionId }, 'artifacts is not a JSON array; code changes are not recorded');
      return false;
    }
    const record = next(findCodeChangeRecord(items), row);
    if (record === undefined) return false;
    const kept = items.filter((item) => !isCodeChangeItem(item));
    const merged = record ? [...kept, record] : kept;
    const saved = await prisma.agentExecution.updateMany({
      where: { id: executionId, artifacts: row.artifacts },
      data: { artifacts: merged.length > 0 ? JSON.stringify(merged) : null },
    });
    if (saved.count > 0) return true;
  }
  logger.warn({ executionId }, 'artifacts kept changing; code changes are not recorded');
  return false;
}

/**
 * Remember what earlier segments recorded and mark a new segment as open, before
 * the agent can write. Never throws.
 *
 * @param prisma - Prisma client / Prisma クライアント
 * @param executionId - Execution about to run / これから実行する実行ID
 * @param measurable - Whether the execution has a worktree / worktree があるか
 * @returns State to pass to closeCodeChangeSegment / 終了時に渡す状態
 */
export async function beginCodeChangeSegment(
  prisma: Prisma,
  executionId: number,
  measurable: boolean,
): Promise<CodeChangeSegment> {
  // Stays incomplete unless the history below is read successfully.
  const segment: CodeChangeSegment = {
    previous: null,
    incomplete: true,
    markerWritten: false,
  };
  try {
    const row = await readRowWithRetry(prisma, executionId);
    if (!row) return segment;
    const previous = findCodeChangeRecord(parseArtifactItems(row.artifacts) ?? []);
    // Kept before the log query so that its failure cannot drop the history.
    segment.previous = previous;
    const lastLog = await prisma.agentExecutionLog.findFirst({
      where: { executionId, ...NOT_TOOL_USAGE },
      orderBy: { sequenceNumber: 'desc' },
      select: { sequenceNumber: true },
    });
    // Logs or run time beyond what the record covers mean an unrecorded segment.
    segment.incomplete = previous
      ? previous.incomplete ||
        previous.open ||
        (lastLog?.sequenceNumber ?? -1) > previous.logSequence ||
        previous.executionTimeMs !== row.executionTimeMs
      : lastLog !== null || row.executionTimeMs !== null;
    // Without a worktree and without history there is nothing to protect.
    if (!measurable && !previous) return segment;
    segment.markerWritten = await swapRecord(prisma, executionId, (current, latest) => {
      // The previous segment may have closed since the read above: merge it.
      const files = new Set([...(previous?.changedFiles ?? []), ...(current?.changedFiles ?? [])]);
      segment.incomplete ||= current?.incomplete === true;
      const marker = buildCodeChangeRecord({
        changedFiles: [...files].sort(),
        incomplete: segment.incomplete,
        open: true,
        logSequence: previous?.logSequence ?? -1,
        executionTimeMs: latest.executionTimeMs,
      });
      // Saving the result drops the column, so what was merged is also held here.
      if (current) segment.previous = marker;
      return marker;
    });
  } catch (e) {
    logger.warn({ err: e, executionId }, 'Failed to start the code change record');
  }
  return segment;
}

/**
 * Close a segment, merging its changed files with every earlier segment. Never
 * throws.
 *
 * @param prisma - Prisma client / Prisma クライアント
 * @param executionId - Execution that ran / 実行ID
 * @param segment - Result of beginCodeChangeSegment / 開始時の状態
 * @param outcome - `ran`: the agent was started. `changedFiles`: null when the
 *   worktree could not be measured. `logSequence`: last queued log number.
 *   エージェント起動の有無・変更パス（測れなければ null）・最後のログ番号
 */
export async function closeCodeChangeSegment(
  prisma: Prisma,
  executionId: number,
  segment: CodeChangeSegment,
  outcome: { ran: boolean; changedFiles: string[] | null; logSequence: number },
): Promise<void> {
  const { previous } = segment;
  const { ran, changedFiles, logSequence } = outcome;
  try {
    await swapRecord(prisma, executionId, (current, row) => {
      // The agent never started: restore the history, or drop our own marker.
      // NOTE: only an empty open marker may be dropped; a record with files or a
      // closed one was saved by another segment after our marker and is kept.
      if (!ran && !previous) {
        if (!current || current.changedFiles.length > 0 || !current.open) return undefined;
        return segment.markerWritten ? null : undefined;
      }
      const measured = ran ? changedFiles : [];
      // Unmeasured with no record anywhere: absence already reads as unknown.
      if (!measured && !current && !previous) return undefined;
      const files = new Set([
        ...(previous?.changedFiles ?? []),
        ...(current?.changedFiles ?? []),
        ...(measured ?? []),
      ]);
      return buildCodeChangeRecord({
        changedFiles: [...files].sort(),
        // `current.open` is not counted: it is normally this segment's own marker.
        incomplete: segment.incomplete || current?.incomplete === true || measured === null,
        open: false,
        logSequence,
        executionTimeMs: row.executionTimeMs,
      });
    });
  } catch (e) {
    logger.warn({ err: e, executionId }, 'Failed to close the code change record');
  }
}
