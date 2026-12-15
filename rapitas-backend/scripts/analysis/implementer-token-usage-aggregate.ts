/**
 * Implementer Token Usage Aggregation
 *
 * Pure aggregation of per-execution usage rows: distributions, the
 * cumulative-or-not judgement for resumed sessions, per-run increments, the
 * top-20 ranking and the prompt part breakdown. No I/O.
 */
import { attributeIncrementalCosts } from '../../services/agents/execution-cost-attribution';
import { measurePromptParts } from '../../services/workflow/prompt-part-metrics';

/** Tool-call counts of one recorded execution. */
export interface ToolProfileCounts {
  total: number;
  byCategory: { read: number; search: number; command: number; edit: number; other: number };
  totalReads: number;
  distinctFiles: number;
  repeatReads: number;
  identicalRepeatReads: number;
  truncated: boolean;
  corruptLines: number;
}

/** One row of GET /agent-metrics/execution-usage. */
export interface UsageRow {
  id: number;
  taskId: number;
  themeId: number | null;
  role: string;
  agentType: string | null;
  modelName: string | null;
  claudeSessionId: string | null;
  status: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  llmCallCount: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  toolProfile: ToolProfileCounts | null;
}

export type Verdict = 'cumulative' | 'not-confirmed' | 'undetermined';

/** A usage row that counts toward the distributions. */
export interface TargetRow extends UsageRow {
  usageRecorded: boolean;
  cacheRow: number | null;
  cacheIncrement: number | null;
  /** Increment for a cumulative executor, the row value otherwise. */
  cacheSelected: number | null;
  turns: number | null;
  isRework: boolean;
}

export interface Distribution {
  count: number;
  median: number | null;
  p90: number | null;
}

const ROLES = ['researcher', 'planner', 'implementer', 'verifier'];
const UNFINISHED = new Set(['running', 'pending']);
const MIN_PAIRS = 20;
const MIN_FOR_P90 = 10;
const TOP_SIZE = 20;

/**
 * Median and nearest-rank 90th percentile of the non-null values.
 *
 * @param values - Samples, null meaning unrecorded / 標本。null は未記録
 * @returns Count, median and p90 (p90 only from 10 samples) / 件数・中央値・上位10%
 */
export function distribution(values: ReadonlyArray<number | null>): Distribution {
  const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { count: 0, median: null, p90: null };
  const mid = Math.floor(n / 2);
  const median = n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  // NOTE: Integer arithmetic — 0.9 * n picks the wrong rank through rounding error.
  const p90 = n >= MIN_FOR_P90 ? sorted[Math.ceil((n * 9) / 10) - 1] : null;
  return { count: n, median, p90 };
}

const hasUsage = (r: UsageRow) =>
  r.inputTokens + r.outputTokens + r.cacheReadInputTokens + r.cacheCreationInputTokens > 0;

const startMs = (r: UsageRow) => Date.parse(r.startedAt as string);

/** Rows whose values may be compared: finished, started and with recorded usage. */
function chainRows(rows: readonly UsageRow[]): UsageRow[] {
  // NOTE: Unrecorded rows are all zero; kept, they would read as a drop and the
  // next row of the session would be counted in full.
  return rows
    .filter((r) => !UNFINISHED.has(r.status) && r.startedAt && hasUsage(r))
    .sort((a, b) => startMs(a) - startMs(b) || a.id - b.id);
}

/**
 * Decide per executor whether resumed sessions report cumulative cache reads.
 *
 * @param rows - Usage rows, in any order / 使用量の行
 * @returns Executor to pair counts and verdict / 実行役ごとの組の数と判定
 */
export function judgeCumulative(rows: readonly UsageRow[]) {
  const result = new Map<string, { pairs: number; nonDecreasing: number; verdict: Verdict }>();
  const previous = new Map<string, number>();
  for (const row of chainRows(rows)) {
    const agent = row.agentType ?? 'unknown';
    const stat = result.get(agent) ?? { pairs: 0, nonDecreasing: 0, verdict: 'undetermined' };
    result.set(agent, stat);
    if (!row.claudeSessionId) continue;
    const key = `${agent}\n${row.claudeSessionId}`;
    const before = previous.get(key);
    previous.set(key, row.cacheReadInputTokens);
    if (before === undefined) continue;
    stat.pairs += 1;
    if (row.cacheReadInputTokens >= before) stat.nonDecreasing += 1;
  }
  for (const stat of result.values()) {
    if (stat.pairs < MIN_PAIRS) continue;
    stat.verdict = stat.nonDecreasing * 10 >= stat.pairs * 9 ? 'cumulative' : 'not-confirmed';
  }
  return result;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.keys()].sort().map((key) => groups.get(key) as T[]);
}

const sum = (values: ReadonlyArray<number | null>) =>
  values.reduce<number>((total, v) => total + (v ?? 0), 0);

/**
 * Aggregate rows fetched from before the window up to its end.
 *
 * @param rows - Rows including the look-back period / 期間より前を含む行
 * @param window - Inclusive createdAt window to report on / 集計する期間
 * @returns Targets, exclusions, verdicts, groups and the top 20 / 集計結果
 */
export function aggregateUsage(rows: readonly UsageRow[], window: { from: Date; to: Date }) {
  const verdicts = judgeCumulative(rows);
  const chained = chainRows(rows);
  const increments = attributeIncrementalCosts(
    chained.map((r) => ({
      costUsd: r.cacheReadInputTokens,
      claudeSessionId: r.claudeSessionId,
      startedAt: new Date(r.startedAt as string),
    })),
  );
  const incrementById = new Map(chained.map((r, i) => [r.id, increments[i]]));
  // NOTE: A row without an executor is a cost record of a diff-review juror call
  // (review-cost-record.ts), not a run of the role, so it takes no part in rework.
  const earliest = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.taskId}\n${r.role}`;
    if (r.startedAt && r.agentType) {
      earliest.set(key, Math.min(earliest.get(key) ?? Infinity, startMs(r)));
    }
  }

  const inWindow = rows.filter((r) => {
    const created = Date.parse(r.createdAt);
    return created >= window.from.getTime() && created <= window.to.getTime();
  });
  const excluded = { unfinished: 0, otherRole: 0, noStart: 0 };
  const targets: TargetRow[] = [];
  for (const r of [...inWindow].sort((a, b) => a.id - b.id)) {
    if (UNFINISHED.has(r.status)) excluded.unfinished += 1;
    else if (!ROLES.includes(r.role)) excluded.otherRole += 1;
    else if (!r.startedAt) excluded.noStart += 1;
    else {
      const usageRecorded = hasUsage(r);
      const cacheRow = usageRecorded ? r.cacheReadInputTokens : null;
      const cacheIncrement = usageRecorded ? (incrementById.get(r.id) ?? null) : null;
      const cumulative = verdicts.get(r.agentType ?? 'unknown')?.verdict === 'cumulative';
      // NOTE: codex has no CLI turn record; its count is auxiliary model calls only.
      const turns = r.agentType !== 'codex' && (r.llmCallCount ?? 0) >= 1 ? r.llmCallCount : null;
      targets.push({
        ...r,
        usageRecorded,
        cacheRow,
        cacheIncrement,
        cacheSelected: cumulative ? cacheIncrement : cacheRow,
        turns,
        isRework:
          r.agentType !== null && (earliest.get(`${r.taskId}\n${r.role}`) as number) < startMs(r),
      });
    }
  }

  const groups = groupBy(targets, (r) => `${r.role}\n${r.agentType}\n${r.modelName}`).map(
    (members) => ({
      role: members[0].role,
      agentType: members[0].agentType ?? 'unknown',
      model: members[0].modelName ?? 'モデル不明',
      runs: members.length,
      turns: distribution(members.map((r) => r.turns)),
      cache: distribution(members.map((r) => r.cacheSelected)),
      usageUnrecorded: members.filter((r) => !r.usageRecorded).length,
      rowSum: sum(members.map((r) => r.cacheRow)),
      incrementSum: sum(members.map((r) => r.cacheIncrement)),
    }),
  );
  const toolTotals = groupBy(
    targets.filter((r) => r.toolProfile),
    (r) => r.role,
  ).map((members) => {
    const of = (key: keyof ToolProfileCounts['byCategory']) =>
      sum(members.map((r) => (r.toolProfile as ToolProfileCounts).byCategory[key]));
    return {
      role: members[0].role,
      runs: members.length,
      read: of('read'),
      search: of('search'),
      command: of('command'),
      edit: of('edit'),
      other: of('other'),
    };
  });
  const codex = inWindow.filter((r) => r.agentType === 'codex');

  return {
    windowCount: inWindow.length,
    excluded,
    usageUnrecorded: targets.filter((r) => !r.usageRecorded).length,
    turnsUnrecorded: targets.filter((r) => r.turns === null).length,
    toolRecorded: targets.filter((r) => r.toolProfile).length,
    codexLowCalls: {
      total: codex.length,
      atMostFive: codex.filter((r) => (r.llmCallCount ?? 0) <= 5).length,
    },
    rework: {
      runs: targets.filter((r) => r.isRework && r.usageRecorded).length,
      tokens: sum(targets.filter((r) => r.isRework).map((r) => r.cacheSelected)),
      totalTokens: sum(targets.map((r) => r.cacheSelected)),
    },
    verdicts,
    targets,
    groups,
    toolTotals,
    top: targets
      .filter((r) => r.usageRecorded)
      .sort((a, b) => (b.cacheSelected as number) - (a.cacheSelected as number) || a.id - b.id)
      .slice(0, TOP_SIZE),
  };
}

/**
 * Break stored prompts down into parts per role and executor.
 *
 * @param prompts - Stored commands with their executor / 指示文と実行役
 * @returns Excluded count and per-group part medians and shares / 部品ごとの中央値と割合
 */
export function summarizePrompts(
  prompts: ReadonlyArray<{ agentType: string; command: string | null }>,
) {
  const measured = prompts.flatMap(({ agentType, command }) => {
    const m = command ? measurePromptParts(command) : null;
    return m && m.format === 'cli-full' && m.role ? [{ agentType, role: m.role, m }] : [];
  });
  const groups = groupBy(measured, (p) => `${p.role}\n${p.agentType}`).map((members) => {
    const keys = [...new Set(members.flatMap((p) => p.m.parts.map((part) => part.part)))];
    const total = sum(members.flatMap((p) => p.m.parts.map((part) => part.estimatedTokens)));
    const parts = keys.map((key) => {
      const values = members.map(
        (p) => p.m.parts.find((part) => part.part === key)?.estimatedTokens ?? 0,
      );
      return { part: key, median: distribution(values).median ?? 0, share: sum(values) / total };
    });
    return {
      role: members[0].role,
      agentType: members[0].agentType,
      count: members.length,
      totalMedian: distribution(members.map((p) => p.m.totalEstimatedTokens)).median ?? 0,
      parts: parts.sort((a, b) => b.share - a.share),
    };
  });
  return { excluded: prompts.length - measured.length, groups };
}
