/**
 * execution-turn-profile
 *
 * Records every tool call of an execution as NDJSON
 * (`<logs dir>/tool-calls/<executionId>.ndjson`) and aggregates one execution's
 * turns, calls per category and re-reads of the same file (task 1709).
 * Kept apart from `plan-ops` so read-only calls never reach the plan-deviation
 * judge. Does not compute distributions across executions.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { getCycleLogFilePath } from '../observability/cycle-event-logger';
import { maskDeviationText } from './plan-deviation/deviation-mask';
import { normalizePath } from './plan-deviation/glob-match';

/** Default per-execution line cap; later calls are dropped and flagged. */
const DEFAULT_MAX_TOOL_CALL_LINES = 5000;

/** One stored tool call. Command bodies and search patterns are never kept. */
export interface ToolCallRecord {
  /** tool_use name / ツール名 */
  tool: string;
  /** ISO timestamp / 記録時刻 */
  at: string;
  /** Masked, normalized path of a file read / 読み取り対象 */
  path?: string;
  /** Requested part of the file (`offset=…,limit=…,pages=…`) / 読み取り範囲 */
  range?: string;
}

/** All stored calls of one execution. */
export interface ToolCallLog {
  records: ToolCallRecord[];
  /** The line cap was reached, so counts are lower bounds / 件数は下限値 */
  truncated: boolean;
  corruptLines: number;
}

/** Store API. */
export interface TurnProfileStore {
  recordToolCall(executionId: number, toolName: string, input: unknown): void;
  /** `null` when the execution has no record file. Throws when it cannot be read. */
  readToolCalls(executionId: number): ToolCallLog | null;
}

/** Coarse kind of a tool call. */
export type ToolCategory = 'read' | 'search' | 'command' | 'edit' | 'other';

/** The `AgentExecution` columns the aggregation needs. */
export interface ExecutionTurnRow {
  id: number;
  startedAt: Date | null;
  llmCallCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

/** Aggregate of one execution. `null` means "not recorded", never zero. */
export interface ExecutionTurnProfile {
  executionId: number;
  turns: number | null;
  cacheReadTokens: number | null;
  toolCalls: {
    total: number;
    byCategory: Record<ToolCategory, number>;
    byTool: Record<string, number>;
  } | null;
  reads: {
    totalReads: number;
    distinctFiles: number;
    /** Reads of a file already read, whatever the range / 同じファイルの2回目以降 */
    repeatReads: number;
    /** Reads of the same file AND range again / 同一範囲の2回目以降 */
    identicalRepeatReads: number;
    /** Sorted by count, descending / 回数の降順 */
    perFile: Array<{ path: string; count: number }>;
  } | null;
  truncated: boolean;
  corruptLines: number;
}

/** Counts of executions, with the unrecorded ones reported separately. */
export interface TurnProfileSummary {
  total: number;
  toolRecorded: number;
  toolUnrecorded: number;
  turnsUnrecorded: number;
  usageUnrecorded: number;
  truncated: number;
}

/** Read tools, with the input key holding the path. */
const READ_PATH_KEYS: ReadonlyMap<string, string> = new Map([
  ['Read', 'file_path'],
  ['NotebookRead', 'notebook_path'],
]);

const RANGE_KEYS = ['offset', 'limit', 'pages'] as const;

const TOOL_CATEGORIES: ReadonlyMap<string, ToolCategory> = new Map([
  ['Read', 'read'],
  ['NotebookRead', 'read'],
  ['Grep', 'search'],
  ['Glob', 'search'],
  ['LS', 'search'],
  ['Bash', 'command'],
  ['PowerShell', 'command'],
  ['Write', 'edit'],
  ['Edit', 'edit'],
  ['MultiEdit', 'edit'],
  ['NotebookEdit', 'edit'],
]);

/**
 * Build the stored line for one tool call. Never throws on a malformed input.
 *
 * @param toolName - tool_use name / ツール名
 * @param input - Raw tool_use input / 生のツール入力
 * @param at - Time of the call / 呼び出し時刻
 * @returns Record holding only what the aggregation needs / 保存行
 */
export function toToolCallRecord(toolName: string, input: unknown, at: Date): ToolCallRecord {
  const record: ToolCallRecord = { tool: toolName, at: at.toISOString() };
  const pathKey = READ_PATH_KEYS.get(toolName);
  if (!pathKey || !input || typeof input !== 'object') return record;
  const fields = input as Record<string, unknown>;
  const path = fields[pathKey];
  if (typeof path !== 'string' || !path.trim()) return record;
  record.path = normalizePath(maskDeviationText(path));
  const range = RANGE_KEYS.filter((key) => ['number', 'string'].includes(typeof fields[key]))
    .map((key) => `${key}=${String(fields[key])}`)
    .join(',');
  if (range) record.range = range;
  return record;
}

/** Read a record file; the caller has checked that it exists. */
function parseToolCallFile(file: string): ToolCallLog {
  const log: ToolCallLog = { records: [], truncated: false, corruptLines: 0 };
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<ToolCallRecord> & { truncated?: boolean };
      if (parsed.truncated) log.truncated = true;
      else if (typeof parsed.tool === 'string') log.records.push(parsed as ToolCallRecord);
      else log.corruptLines++;
    } catch {
      // A line cut off by a crash or a concurrent append is counted, not fatal.
      log.corruptLines++;
    }
  }
  return log;
}

/**
 * Create a tool-call store.
 *
 * @param options - Base directory (tests inject a temp dir) and line cap / 保存先と行数上限
 * @returns Store bound to `<baseDir>/tool-calls` / ストア
 */
export function createTurnProfileStore(
  options: { baseDir?: string; maxLines?: number } = {},
): TurnProfileStore {
  const maxLines = options.maxLines ?? DEFAULT_MAX_TOOL_CALL_LINES;
  const dir = join(options.baseDir ?? dirname(getCycleLogFilePath()), 'tool-calls');
  // Seeded from disk on first touch so the cap also holds across restarts.
  const counters = new Map<number, { count: number; truncated: boolean }>();
  const fileFor = (executionId: number) => join(dir, `${Math.trunc(executionId)}.ndjson`);

  const readToolCalls = (executionId: number): ToolCallLog | null => {
    const file = fileFor(executionId);
    return existsSync(file) ? parseToolCallFile(file) : null;
  };

  return {
    // NOTE: Synchronous on purpose — no await may split the cap check from the append.
    recordToolCall(executionId, toolName, input) {
      let counter = counters.get(executionId);
      if (!counter) {
        const log = readToolCalls(executionId);
        counter = { count: log?.records.length ?? 0, truncated: log?.truncated ?? false };
        counters.set(executionId, counter);
      }
      const full = counter.count >= maxLines;
      if (full && counter.truncated) return;
      const line = full
        ? { truncated: true, maxLines }
        : toToolCallRecord(toolName, input, new Date());
      mkdirSync(dir, { recursive: true });
      appendFileSync(fileFor(executionId), `${JSON.stringify(line)}\n`, 'utf-8');
      if (full) counter.truncated = true;
      else counter.count++;
    },
    readToolCalls,
  };
}

let defaultStore: TurnProfileStore | null = null;

/** Process-wide store writing next to the cycle logs, created on first use. */
export function getTurnProfileStore(): TurnProfileStore {
  defaultStore ??= createTurnProfileStore();
  return defaultStore;
}

/** Tally calls per category and per tool. */
function countCalls(records: readonly ToolCallRecord[]) {
  const byCategory: Record<ToolCategory, number> = {
    read: 0,
    search: 0,
    command: 0,
    edit: 0,
    other: 0,
  };
  const byTool = new Map<string, number>();
  for (const { tool } of records) {
    byCategory[TOOL_CATEGORIES.get(tool) ?? 'other']++;
    byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
  }
  return { total: records.length, byCategory, byTool: Object.fromEntries(byTool) };
}

/** Tally reads per file; a read without a path cannot be matched to another. */
function countReads(records: readonly ToolCallRecord[]) {
  const reads = records.filter((r) => TOOL_CATEGORIES.get(r.tool) === 'read');
  const perPath = new Map<string, number>();
  const parts = new Set<string>();
  let pathed = 0;
  for (const { path, range } of reads) {
    if (!path) continue;
    pathed++;
    perPath.set(path, (perPath.get(path) ?? 0) + 1);
    parts.add(JSON.stringify([path, range ?? '']));
  }
  return {
    totalReads: reads.length,
    distinctFiles: perPath.size,
    repeatReads: pathed - perPath.size,
    identicalRepeatReads: pathed - parts.size,
    perFile: [...perPath]
      .map(([path, count]) => ({ path, count }))
      .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path)),
  };
}

/**
 * Aggregate one execution.
 *
 * @param row - Execution columns / 実行行
 * @param log - Stored calls, `null` when there is no file / 記録
 * @param options - `recordingSince`: when recording was deployed; earlier runs
 *   have at most a partial log / 記録を追加した日時
 * @returns Profile with `null` for everything not recorded / 実行1件の集計
 */
export function buildExecutionTurnProfile(
  row: ExecutionTurnRow,
  log: ToolCallLog | null,
  options: { recordingSince: Date },
): ExecutionTurnProfile {
  const recorded =
    log && row.startedAt && row.startedAt.getTime() >= options.recordingSince.getTime()
      ? log
      : null;
  // All four columns default to 0, so all-zero means usage was never saved.
  const { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } = row;
  const hasUsage = inputTokens + outputTokens + cacheReadInputTokens + cacheCreationInputTokens > 0;
  return {
    executionId: row.id,
    turns: row.llmCallCount >= 1 ? row.llmCallCount : null,
    cacheReadTokens: hasUsage ? row.cacheReadInputTokens : null,
    toolCalls: recorded ? countCalls(recorded.records) : null,
    reads: recorded ? countReads(recorded.records) : null,
    truncated: recorded?.truncated ?? false,
    corruptLines: recorded?.corruptLines ?? 0,
  };
}

/**
 * Count recorded and unrecorded executions.
 *
 * @param profiles - Per-execution aggregates / 実行ごとの集計
 * @returns Counts to report next to any statistic / 件数の集計
 */
export function summarizeTurnProfiles(
  profiles: readonly ExecutionTurnProfile[],
): TurnProfileSummary {
  const count = (predicate: (p: ExecutionTurnProfile) => boolean) =>
    profiles.filter(predicate).length;
  return {
    total: profiles.length,
    toolRecorded: count((p) => p.toolCalls !== null),
    toolUnrecorded: count((p) => p.toolCalls === null),
    turnsUnrecorded: count((p) => p.turns === null),
    usageUnrecorded: count((p) => p.cacheReadTokens === null),
    truncated: count((p) => p.truncated),
  };
}
