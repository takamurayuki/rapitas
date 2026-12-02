/**
 * usage-aggregate-core
 *
 * Pure classification and aggregation of AgentExecution rows into the weekly
 * role x model x provider usage report (task 1705). No DB access — rows come
 * from usage-aggregate-collect. Not responsible for rendering.
 */
import { inferProviderFromModelName } from '../../ai/provider-cooldown';
import { agentTypeToProvider } from '../../ai/agent-fallback';
import { REVIEW_COST_COMMAND } from '../../agents/review-cost-rows';
import type { UsageGroupRow, UsageMax, UsageReport, UsageRow } from './usage-aggregate-types';

/** Report range in days. */
export const USAGE_WINDOW_DAYS = 7;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const UNKNOWN = 'unknown';

/** Juror prefix written by review-cost-record → canonical provider. */
const JUROR_PROVIDERS: Record<string, string> = {
  chatgpt: 'openai',
  openai: 'openai',
  codex: 'openai',
  claude: 'claude',
  gemini: 'gemini',
  ollama: 'ollama',
};

interface ReviewOutput {
  seatId?: string;
  juror?: string;
}

/** Parse the JSON `output` of a review-cost row; null when unreadable. */
function readReviewOutput(row: UsageRow): ReviewOutput | null {
  if (!row.output) return null;
  try {
    const parsed: unknown = JSON.parse(row.output);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // 保存済み JSON も未検証の入力として扱い、有効な文字列だけを取り出す。
    return {
      seatId: 'seatId' in parsed && typeof parsed.seatId === 'string' ? parsed.seatId : undefined,
      juror: 'juror' in parsed && typeof parsed.juror === 'string' ? parsed.juror : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Role of one row. Review seat rows are checked first: they hang under the
 * newest session, so their session mode would otherwise mix them into the
 * implementer / verifier they judged.
 *
 * @param row - Execution row / 実行行
 * @returns researcher|planner|...|review:<seat>|unknown / 役割
 */
export function classifyRole(row: UsageRow): string {
  if (row.command === REVIEW_COST_COMMAND) {
    const seatId = readReviewOutput(row)?.seatId;
    return `review:${seatId || UNKNOWN}`;
  }
  const mode = row.sessionMode;
  if (mode?.startsWith('workflow-') && mode.length > 'workflow-'.length) {
    return mode.slice('workflow-'.length);
  }
  return UNKNOWN;
}

/**
 * Provider of one row: juror prefix (seat rows) → model name → agent type.
 *
 * @param row - Execution row / 実行行
 * @returns claude|openai|gemini|ollama|unknown / プロバイダー
 */
export function classifyProvider(row: UsageRow): string {
  if (row.command === REVIEW_COST_COMMAND) {
    const prefix = readReviewOutput(row)?.juror?.split(':')[0]?.toLowerCase();
    if (prefix && JUROR_PROVIDERS[prefix]) return JUROR_PROVIDERS[prefix];
  }
  return inferProviderFromModelName(row.modelName) ?? agentTypeToProvider(row.agentType) ?? UNKNOWN;
}

/** Model label; a null model name is shown as unknown. */
function classifyModel(row: UsageRow): string {
  return row.modelName || UNKNOWN;
}

function durationOf(row: UsageRow): number {
  if (row.executionTimeMs != null) return row.executionTimeMs;
  if (row.startedAt && row.completedAt) {
    return Math.max(0, row.completedAt.getTime() - row.startedAt.getTime());
  }
  return 0;
}

const tokensOf = (row: UsageRow): number =>
  row.inputTokens + row.outputTokens + row.cacheReadInputTokens + row.cacheCreationInputTokens;

const isAllZero = (row: UsageRow): boolean => tokensOf(row) === 0 && row.tokensUsed === 0;

const zeroMax = (): UsageMax => ({ executionCount: 0, durationMs: 0, tokens: 0 });

function emptyBody(): Omit<UsageGroupRow, 'role' | 'model' | 'provider'> {
  return {
    executionCount: 0,
    recordedExecutionCount: 0,
    totalDurationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    unrecordedExecutionCount: 0,
    zeroTokenCount: 0,
    nonCompletedExecutionCount: 0,
    dailyMax: zeroMax(),
    hourlyMax1h: zeroMax(),
    maxWindow5h: zeroMax(),
  };
}

interface Sample {
  at: number;
  durationMs: number;
  tokens: number;
}

function pickMax(best: UsageMax, cur: UsageMax): UsageMax {
  return {
    executionCount: Math.max(best.executionCount, cur.executionCount),
    durationMs: Math.max(best.durationMs, cur.durationMs),
    tokens: Math.max(best.tokens, cur.tokens),
  };
}

/** Max of each measure over sliding windows `[t, t + width)` anchored at each sample. */
function slidingMax(samples: Sample[], width: number): UsageMax {
  let best = zeroMax();
  let hi = 0;
  const cur = zeroMax();
  let lo = 0;
  // samples are sorted ascending by `at`; lo is the anchor, hi the exclusive end.
  for (lo = 0; lo < samples.length; lo++) {
    if (hi < lo) hi = lo;
    while (hi < samples.length && samples[hi].at < samples[lo].at + width) hi++;
    cur.executionCount = 0;
    cur.durationMs = 0;
    cur.tokens = 0;
    for (let i = lo; i < hi; i++) {
      cur.executionCount += 1;
      cur.durationMs += samples[i].durationMs;
      cur.tokens += samples[i].tokens;
    }
    best = pickMax(best, cur);
  }
  return best;
}

/** Max of each measure over local calendar days. */
function dailyMax(samples: Sample[]): UsageMax {
  const days = new Map<string, UsageMax>();
  for (const s of samples) {
    const d = new Date(s.at);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const acc = days.get(key) ?? zeroMax();
    acc.executionCount += 1;
    acc.durationMs += s.durationMs;
    acc.tokens += s.tokens;
    days.set(key, acc);
  }
  let best = zeroMax();
  for (const v of days.values()) best = pickMax(best, v);
  return best;
}

/**
 * Aggregate the last 7 days of executions by role x model x provider.
 * Rows count by `startedAt`; rows without one, older than 7 days or in the
 * future are skipped. Counting is per AgentExecution row (never the session
 * totals), so review seat rows cannot double count the run they judged.
 *
 * @param rows - Execution rows / 実行行
 * @param now - Report end, injected for tests / 集計終端
 * @returns Usage report / 使用量レポート
 */
export function aggregateUsage(rows: UsageRow[], now: Date): UsageReport {
  const to = now.getTime();
  const from = to - USAGE_WINDOW_DAYS * DAY_MS;
  const groups = new Map<string, UsageGroupRow>();
  const samples = new Map<string, Sample[]>();
  let unknownRole = 0;
  let unknownProvider = 0;

  for (const row of rows) {
    const start = row.startedAt?.getTime();
    if (start === undefined || start < from || start > to) continue;
    const role = classifyRole(row);
    const provider = classifyProvider(row);
    const model = classifyModel(row);
    if (role === UNKNOWN || role === `review:${UNKNOWN}`) unknownRole++;
    if (provider === UNKNOWN) unknownProvider++;
    const key = `${role}\u0000${model}\u0000${provider}`;
    let g = groups.get(key);
    if (!g) {
      g = { role, model, provider, ...emptyBody() };
      groups.set(key, g);
      samples.set(key, []);
    }
    g.executionCount++;
    g.totalDurationMs += durationOf(row);
    if (row.status !== 'completed') {
      g.nonCompletedExecutionCount++;
    } else if (isAllZero(row)) {
      // Completed with nothing recorded: not a real zero (pre-1625 Codex rows).
      if (provider === 'openai') g.unrecordedExecutionCount++;
      else g.zeroTokenCount++;
    } else {
      g.recordedExecutionCount++;
    }
    // Failed rows keep whatever was recorded; completed all-zero rows add 0 anyway.
    g.inputTokens += row.inputTokens;
    g.outputTokens += row.outputTokens;
    g.cacheCreationTokens += row.cacheCreationInputTokens;
    g.cacheReadTokens += row.cacheReadInputTokens;
    samples.get(key)!.push({ at: start, durationMs: durationOf(row), tokens: tokensOf(row) });
  }

  const out: UsageGroupRow[] = [];
  for (const [key, g] of groups) {
    const list = samples.get(key)!.sort((a, b) => a.at - b.at);
    g.dailyMax = dailyMax(list);
    g.hourlyMax1h = slidingMax(list, HOUR_MS);
    g.maxWindow5h = slidingMax(list, 5 * HOUR_MS);
    out.push(g);
  }
  out.sort((a, b) => b.executionCount - a.executionCount || a.role.localeCompare(b.role));

  const totals = emptyBody();
  for (const g of out) {
    totals.executionCount += g.executionCount;
    totals.recordedExecutionCount += g.recordedExecutionCount;
    totals.totalDurationMs += g.totalDurationMs;
    totals.inputTokens += g.inputTokens;
    totals.outputTokens += g.outputTokens;
    totals.cacheCreationTokens += g.cacheCreationTokens;
    totals.cacheReadTokens += g.cacheReadTokens;
    totals.unrecordedExecutionCount += g.unrecordedExecutionCount;
    totals.zeroTokenCount += g.zeroTokenCount;
    totals.nonCompletedExecutionCount += g.nonCompletedExecutionCount;
  }
  // NOTE: Totals' windows come from all samples together, not a sum of group maxima.
  const all = [...samples.values()].flat().sort((a, b) => a.at - b.at);
  totals.dailyMax = dailyMax(all);
  totals.hourlyMax1h = slidingMax(all, HOUR_MS);
  totals.maxWindow5h = slidingMax(all, 5 * HOUR_MS);

  return {
    generatedAt: now.toISOString(),
    windowDays: USAGE_WINDOW_DAYS,
    from: new Date(from).toISOString(),
    to: now.toISOString(),
    rows: out,
    unknown: { roleCount: unknownRole, providerCount: unknownProvider },
    totals,
  };
}
