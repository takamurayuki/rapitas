/**
 * usage-aggregate-types
 *
 * Input row and response shapes of the weekly usage aggregation (task 1705).
 * Types only — classification lives in usage-aggregate-core.
 */

/** Columns of one AgentExecution row the aggregation reads. */
export interface UsageRow {
  command: string;
  status: string;
  output: string | null;
  modelName: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  executionTimeMs: number | null;
  tokensUsed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** AgentSession.mode, e.g. `workflow-implementer`. */
  sessionMode: string | null;
  /** AIAgentConfig.agentType, e.g. `codex`. */
  agentType: string | null;
}

/** Maximum of each measure over a set of windows. */
export interface UsageMax {
  executionCount: number;
  durationMs: number;
  tokens: number;
}

/** One role x model x provider line of the response. */
export interface UsageGroupRow {
  role: string;
  model: string;
  provider: string;
  executionCount: number;
  recordedExecutionCount: number;
  totalDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /** Completed all-zero rows of provider `openai` (pre-1625 Codex rows). */
  unrecordedExecutionCount: number;
  /** Completed all-zero rows of every other provider. */
  zeroTokenCount: number;
  /** Failed / cancelled / running rows; never counted as unrecorded. */
  nonCompletedExecutionCount: number;
  dailyMax: UsageMax;
  hourlyMax1h: UsageMax;
  maxWindow5h: UsageMax;
}

/** Response of GET /agents/supervision/usage. */
export interface UsageReport {
  generatedAt: string;
  windowDays: number;
  from: string;
  to: string;
  rows: UsageGroupRow[];
  unknown: { roleCount: number; providerCount: number };
  totals: Omit<UsageGroupRow, 'role' | 'model' | 'provider'>;
}
