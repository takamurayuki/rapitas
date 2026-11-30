/**
 * plan-deviation/worktree-changes/worktree-change-recorder
 *
 * Records, as `file_change` operations, the files an execution actually changed
 * in its worktree: the diff between the tree before the agent starts and the
 * tree at log cleanup. Catches rewrites made by scripts inside Bash, which tool
 * records cannot show. Not responsible for classification, and does not measure
 * shared working directories (only `AgentSession.worktreePath`).
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../../../../config/logger';
import type { AgentExecutionResult, BaseAgent } from '../../../agents/base-agent';
import type { OutputHandlerContext } from '../../../agents/orchestrator/execution-helpers-types';
import type { LogChunkManager } from '../../../agents/orchestrator/log-chunk-manager';
import { stagedTreeIdentity } from '../../publish/workflow-auto-commit-tree-identity';
import { getOperationStore } from '../operation-store';

const execFileAsync = promisify(execFile);
const logger = createLogger('worktree-change-recorder');
const GIT_TIMEOUT_MS = 60_000;

/** State of the worktree before the first agent of an interval ran. */
interface StartSnapshot {
  worktreePath: string;
  tree: string;
}

/** One measured interval; shared by every agent attached to the same log manager. */
interface Interval {
  start: Promise<StartSnapshot | null> | null;
}

/** The agent methods as they were before wrapping. */
interface OriginalMethods {
  execute: BaseAgent['execute'];
  stop: BaseAgent['stop'] | null;
}

// Memory only by decision: after a process restart the earlier start is lost
// and only the resumed interval is counted.
const intervals = new WeakMap<LogChunkManager, Interval>();
const originals = new WeakMap<BaseAgent, OriginalMethods>();

async function measureStart(ctx: OutputHandlerContext): Promise<StartSnapshot | null> {
  try {
    const session = await ctx.prisma.agentSession.findUnique({
      where: { id: ctx.sessionId },
      select: { worktreePath: true },
    });
    const worktreePath = session?.worktreePath;
    if (!worktreePath) return null;
    const tree = await stagedTreeIdentity(worktreePath);
    if (!tree) {
      logger.warn(
        { executionId: ctx.executionId },
        'Could not measure the worktree before the run; script changes are not recorded',
      );
      return null;
    }
    return { worktreePath, tree };
  } catch (e) {
    logger.warn({ err: e, executionId: ctx.executionId }, 'Failed to measure the start worktree');
    return null;
  }
}

/** Diff the current tree against the start and record the changed paths. Never throws. */
async function recordInterval(executionId: number, interval: Interval): Promise<void> {
  try {
    const start = await interval.start;
    if (!start) return;
    const { worktreePath, tree } = start;
    const end = await stagedTreeIdentity(worktreePath);
    if (!end) {
      logger.warn({ executionId }, 'Could not measure the worktree after the run');
      return;
    }
    if (end === tree) return;
    // --no-renames: a rename counts as both the old and the new path.
    const { stdout } = await execFileAsync(
      'git',
      ['diff', '--name-only', '-z', '--no-renames', tree, end],
      {
        cwd: worktreePath,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    getOperationStore().recordChangedFiles(
      executionId,
      stdout.split('\0').filter(Boolean),
      worktreePath,
    );
  } catch (e) {
    // Observation only: a throw here would skip the final log flush in cleanup().
    logger.warn({ err: e, executionId }, 'Failed to record worktree changes');
  }
}

/**
 * Measure the session's worktree around the agent's run and record the files
 * changed in between. Wraps `execute` (so the start is measured before the
 * agent can write) and `stop` on this instance, and measures the end at log
 * cleanup. Does nothing when the agent or Prisma client lacks what is needed.
 *
 * @param agent - Agent about to run / これから実行するエージェント
 * @param ctx - Output context of the execution / 実行の出力コンテキスト
 * @param logManager - Log manager whose cleanup ends the interval / 区間の終わりを知らせるログ管理
 */
export function attachWorktreeChangeRecording(
  agent: BaseAgent,
  ctx: OutputHandlerContext,
  logManager: LogChunkManager,
): void {
  if (typeof agent.execute !== 'function' || !ctx.prisma?.agentSession) return;

  let interval = intervals.get(logManager);
  if (!interval) {
    const created: Interval = { start: null };
    intervals.set(logManager, created);
    logManager.registerCleanup(() => recordInterval(ctx.executionId, created));
    interval = created;
  }
  const current = interval;

  // Re-wrap from the originals so attaching twice never nests wrappers.
  let original = originals.get(agent);
  if (!original) {
    original = {
      execute: agent.execute.bind(agent),
      stop: typeof agent.stop === 'function' ? agent.stop.bind(agent) : null,
    };
    originals.set(agent, original);
  }
  const { execute, stop } = original;

  let stopRequests = 0;
  if (stop) {
    agent.stop = () => {
      stopRequests += 1;
      return stop();
    };
  }

  agent.execute = async (task, options): Promise<AgentExecutionResult> => {
    const stopsAtEntry = stopRequests;
    current.start ??= measureStart(ctx);
    await current.start;
    // NOTE: stop() is a no-op while the agent has no process yet, so a stop that
    // arrived during the measurement must be honoured here or the agent would
    // start after the user stopped it.
    if (stopRequests !== stopsAtEntry || ctx.state.status === 'cancelled') {
      return {
        success: false,
        output: ctx.state.output ?? '',
        failureType: 'cancelled',
        errorMessage: 'Execution stopped before start',
      };
    }
    return execute(task, options);
  };
}
