/**
 * tool-usage-recorder
 *
 * Adds up the tool results of one run segment per tool name and stores them as
 * the execution's single `tool_usage` log row. Not responsible for measuring a
 * result (the output parsers do) or for reading the rows back.
 */
import { createLogger } from '../../../config/logger';
import { readExecutionWorkspace } from '../../tenancy/child-workspace-extension';
import { setToolResultListener, TOOL_USAGE_LOG_TYPE } from '../tool-usage-log';
import type { OutputHandlerContext } from './execution-helpers-types';
import type { LogChunkManager } from './log-chunk-manager';

const logger = createLogger('tool-usage-recorder');

/** Totals of one tool. */
interface ToolUsage {
  count: number;
  chars: number;
  max: number;
}

// Keyed by the log manager so fallback agents of one segment share a tally.
const tallies = new WeakMap<LogChunkManager, Map<string, ToolUsage>>();

function add(tally: Map<string, ToolUsage>, name: string, usage: ToolUsage): void {
  const sum = tally.get(name) ?? { count: 0, chars: 0, max: 0 };
  tally.set(name, {
    count: sum.count + usage.count,
    chars: sum.chars + usage.chars,
    max: Math.max(sum.max, usage.max),
  });
}

/** Add the totals an earlier segment stored; an unreadable value is ignored. */
function addStored(tally: Map<string, ToolUsage>, json: string): void {
  try {
    for (const [name, usage] of Object.entries(JSON.parse(json) as Record<string, ToolUsage>)) {
      add(tally, name, usage);
    }
  } catch (err) {
    logger.warn({ err }, 'Stored tool usage could not be parsed; overwriting it');
  }
}

async function persist(
  ctx: OutputHandlerContext,
  logManager: LogChunkManager,
  tally: Map<string, ToolUsage>,
): Promise<void> {
  if (tally.size === 0) return;
  // NOTE: Taken before the first await so a second cleanup cannot count it twice.
  const taken = new Map(tally);
  tally.clear();
  try {
    const existing = await ctx.prisma.agentExecutionLog.findFirst({
      where: { executionId: ctx.executionId, logType: TOOL_USAGE_LOG_TYPE },
      select: { id: true, logChunk: true },
    });
    if (existing) addStored(taken, existing.logChunk);
    const logChunk = JSON.stringify(Object.fromEntries(taken));
    if (existing) {
      await ctx.prisma.agentExecutionLog.update({
        where: { id: existing.id },
        data: { logChunk },
      });
      return;
    }
    await ctx.prisma.agentExecutionLog.create({
      data: {
        // NOTE: The agent worker's client has no extensions, so the row is stamped here.
        ...(await readExecutionWorkspace(ctx.prisma, ctx.executionId)),
        executionId: ctx.executionId,
        logChunk,
        logType: TOOL_USAGE_LOG_TYPE,
        sequenceNumber: logManager.lastQueuedSequence() + 1,
        timestamp: new Date(),
      },
    });
  } catch (err) {
    logger.warn({ err, executionId: ctx.executionId }, 'Failed to store tool usage');
  }
}

/**
 * Count the agent's tool results and store them when the log manager closes.
 *
 * NOTE: The row is written directly after the last log flush instead of being
 * queued, so that it is still stored when that flush gives up.
 *
 * @param agent - Agent about to run / これから実行するエージェント
 * @param ctx - Output context of the execution / 実行の出力コンテキスト
 * @param logManager - Log manager whose cleanup ends the segment / 区間の終わりを知らせるログ管理
 */
export function attachToolUsageRecording(
  agent: object,
  ctx: OutputHandlerContext,
  logManager: LogChunkManager,
): void {
  let tally = tallies.get(logManager);
  if (!tally) {
    const created = new Map<string, ToolUsage>();
    logManager.registerFinalizer(() => persist(ctx, logManager, created));
    tallies.set(logManager, created);
    tally = created;
  }
  const current = tally;
  setToolResultListener(agent, (name, chars) =>
    add(current, name, { count: 1, chars, max: chars }),
  );
}
