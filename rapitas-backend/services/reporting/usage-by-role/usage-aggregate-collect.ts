/**
 * usage-aggregate-collect
 *
 * Reads the last 7 days of AgentExecution rows (read-only) and hands them to
 * the pure aggregation core. Not responsible for classification.
 */
import { prisma } from '../../../config/database';
import { REVIEW_COST_COMMAND } from '../../agents/review-cost-rows';
import { aggregateUsage, USAGE_WINDOW_DAYS } from './usage-aggregate-core';
import type { UsageReport, UsageRow } from './usage-aggregate-types';

/**
 * Build the weekly usage report ending at `now`.
 *
 * @param now - Report end / 集計終端
 * @returns Usage report / 使用量レポート
 * @throws When the database read fails / DB 読み取り失敗時
 */
export async function collectUsageReport(now: Date = new Date()): Promise<UsageReport> {
  const from = new Date(now.getTime() - USAGE_WINDOW_DAYS * 24 * 3_600_000);
  const range = { startedAt: { gte: from, lte: now } };
  // Columns are narrowed: startedAt has no index, so keep the row small.
  const select = {
    command: true,
    status: true,
    modelName: true,
    startedAt: true,
    completedAt: true,
    executionTimeMs: true,
    tokensUsed: true,
    inputTokens: true,
    outputTokens: true,
    cacheReadInputTokens: true,
    cacheCreationInputTokens: true,
    session: { select: { mode: true } },
    agentConfig: { select: { agentType: true } },
  } as const;
  // Only review cost rows need `output` (seat / juror); reading it for every
  // run would pull each agent transcript into memory, so it is a second query.
  const [found, reviews] = await Promise.all([
    prisma.agentExecution.findMany({
      where: { ...range, command: { not: REVIEW_COST_COMMAND } },
      select,
    }),
    prisma.agentExecution.findMany({
      where: { ...range, command: REVIEW_COST_COMMAND },
      select: { ...select, output: true },
    }),
  ]);
  const rows: UsageRow[] = [...found, ...reviews].map((r) => ({
    command: r.command,
    status: r.status,
    output: 'output' in r ? (r.output as string | null) : null,
    modelName: r.modelName,
    startedAt: r.startedAt,
    completedAt: r.completedAt,
    executionTimeMs: r.executionTimeMs,
    tokensUsed: r.tokensUsed,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheReadInputTokens: r.cacheReadInputTokens,
    cacheCreationInputTokens: r.cacheCreationInputTokens,
    sessionMode: r.session?.mode ?? null,
    agentType: r.agentConfig?.agentType ?? null,
  }));
  return aggregateUsage(rows, now);
}
