/**
 * Execution Usage Query
 *
 * Read-only per-execution usage (turns, tokens, tool-call counts). Only the
 * listed columns are read and copied, so prompts, output, logs and file paths
 * never leave this module. Does not validate request parameters.
 */

import { prisma } from '../../../../../config/database';
import {
  buildExecutionTurnProfile,
  getTurnProfileStore,
  type ExecutionTurnProfile,
  type ExecutionTurnRow,
  type TurnProfileStore,
} from '../../../../../services/workflow/execution-turn-profile';
import { normalizeRole } from '../usage-breakdown/usage-breakdown-role';

/**
 * When tool-call recording went live (restart of 2026-12-02 15:28 UTC, task
 * 1709). Runs started earlier have at most a partial record.
 */
export const TOOL_CALL_RECORDING_SINCE = new Date('2026-12-02T15:28:00.000Z');

/** Validated query parameters. */
export interface ExecutionUsageParams {
  from: Date;
  to: Date;
  afterId: number;
  limit: number;
}

interface UsageRow extends ExecutionTurnRow {
  status: string;
  createdAt: Date;
  completedAt: Date | null;
  modelName: string | null;
  claudeSessionId: string | null;
  agentConfig: { agentType: string } | null;
  session: {
    mode: string | null;
    config: { taskId: number; task: { themeId: number | null } };
  };
}

// NOTE: An allow list — adding command / output / logs here would expose prompts.
const USAGE_SELECT = {
  id: true,
  status: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  modelName: true,
  claudeSessionId: true,
  llmCallCount: true,
  inputTokens: true,
  outputTokens: true,
  cacheReadInputTokens: true,
  cacheCreationInputTokens: true,
  agentConfig: { select: { agentType: true } },
  session: {
    select: {
      mode: true,
      config: { select: { taskId: true, task: { select: { themeId: true } } } },
    },
  },
} as const;

/** Keep the counts only; `perFile` and `byTool` are deliberately not copied. */
function toToolProfile({ toolCalls, reads, truncated, corruptLines }: ExecutionTurnProfile) {
  if (!toolCalls || !reads) return null;
  const { read, search, command, edit, other } = toolCalls.byCategory;
  return {
    total: toolCalls.total,
    byCategory: { read, search, command, edit, other },
    totalReads: reads.totalReads,
    distinctFiles: reads.distinctFiles,
    repeatReads: reads.repeatReads,
    identicalRepeatReads: reads.identicalRepeatReads,
    truncated,
    corruptLines,
  };
}

function toExecutionUsage(row: UsageRow, store: TurnProfileStore) {
  const profile = buildExecutionTurnProfile(row, store.readToolCalls(row.id), {
    recordingSince: TOOL_CALL_RECORDING_SINCE,
  });
  return {
    id: row.id,
    taskId: row.session.config.taskId,
    themeId: row.session.config.task.themeId,
    role: normalizeRole(row.session.mode),
    agentType: row.agentConfig?.agentType ?? null,
    modelName: row.modelName,
    claudeSessionId: row.claudeSessionId,
    status: row.status,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    // The row values, not the profile's: that one turns unrecorded into null.
    llmCallCount: row.llmCallCount,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadInputTokens: row.cacheReadInputTokens,
    cacheCreationInputTokens: row.cacheCreationInputTokens,
    toolProfile: toToolProfile(profile),
  };
}

/**
 * Fetch one page of per-execution usage, ordered by id.
 *
 * @param params - Window on createdAt (inclusive) and page position / 期間とページ位置
 * @param store - Tool-call record store / ツール呼び出し記録
 * @returns Page; `total` counts the whole window / ページと期間内の全件数
 * @throws When the database or an existing record file cannot be read / 読み取り失敗
 */
export async function getExecutionUsage(
  { from, to, afterId, limit }: ExecutionUsageParams,
  store: TurnProfileStore = getTurnProfileStore(),
) {
  const createdAt = { gte: from, lte: to };
  const total = await prisma.agentExecution.count({ where: { createdAt } });
  // One extra row tells whether another page exists without a second query.
  const found = (await prisma.agentExecution.findMany({
    where: { createdAt, id: { gt: afterId } },
    orderBy: { id: 'asc' },
    take: limit + 1,
    select: USAGE_SELECT,
  })) as unknown as UsageRow[];
  const page = found.slice(0, limit);
  return {
    recordingSince: TOOL_CALL_RECORDING_SINCE.toISOString(),
    total,
    nextAfterId: found.length > limit ? page[page.length - 1].id : null,
    executions: page.map((row) => toExecutionUsage(row, store)),
  };
}
