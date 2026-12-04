/**
 * stopped-execution-sweep
 *
 * Runs the phase-end residue sweep for executions that were just stopped by
 * the time limit or by an operator (stop-task-agents' stopExecutions). Not
 * responsible for stopping the agents themselves.
 */
import { createLogger } from '../../../config/logger';
import { sweepPhaseResidue, type PhaseEndReason } from './phase-residue-sweep';

const logger = createLogger('stopped-execution-sweep');

/** Minimal Prisma surface: the stopped executions' session worktrees. */
export interface SessionWorktreeReader {
  agentSession: {
    findMany: (args: {
      where: { agentExecutions: { some: { id: { in: number[] } } } };
      select: { worktreePath: true };
    }) => Promise<Array<{ worktreePath: string | null }>>;
  };
}

/** Sweep function, injectable for tests. */
export type ResidueSweeper = (
  workdir: string,
  opts: { reason: PhaseEndReason; phaseEndedAt?: number },
) => Promise<unknown>;

/**
 * Classify a stop reason. The time-limit path stops through
 * stopFailedPhaseAgents ("Phase failed: …"); everything else is an operator or
 * scheduler stop.
 *
 * @param reason - Stop reason recorded on the executions / 停止理由
 * @returns Phase end reason / フェーズの終わり方
 */
export function phaseEndReasonFor(reason: string): PhaseEndReason {
  // NOTE: Two patterns, not one alternation: `^` bound only the first branch of
  // `/^Phase failed|timed? ?out|.../`, which CodeQL flagged as misleading (PR #1795).
  const timedOut = /^Phase failed/i.test(reason) || /timed? ?out|time limit|hang/i.test(reason);
  return timedOut ? 'timeout' : 'operator-stop';
}

/**
 * Read the stopped executions' worktrees. Run BEFORE the stop: settling the
 * sessions may clear worktreePath.
 *
 * @param db - Prisma (or a test double) / Prisma
 * @param executionIds - Executions being stopped / 停止する実行
 * @returns Distinct worktree paths / worktree のパス
 */
export async function readStoppedWorktrees(db: unknown, executionIds: number[]): Promise<string[]> {
  if (executionIds.length === 0) return [];
  try {
    const rows = await (db as SessionWorktreeReader).agentSession.findMany({
      where: { agentExecutions: { some: { id: { in: executionIds } } } },
      select: { worktreePath: true },
    });
    return [...new Set(rows.map((r) => r.worktreePath).filter((p): p is string => !!p))];
  } catch (err) {
    logger.warn({ err, executionIds }, '[stopped-execution-sweep] worktree lookup failed');
    return [];
  }
}

/**
 * Sweep each worktree's residue; a failure is logged and never fails the stop.
 *
 * @param worktrees - Worktrees of the stopped executions / 停止した実行の worktree
 * @param reason - Stop reason / 停止理由
 * @param sweep - Residue sweep / 残存の掃除
 */
export async function sweepStoppedWorktrees(
  worktrees: string[],
  reason: string,
  phaseEndedAt: number,
  sweep: ResidueSweeper = sweepPhaseResidue,
): Promise<void> {
  for (const workdir of worktrees) {
    try {
      await sweep(workdir, { reason: phaseEndReasonFor(reason), phaseEndedAt });
    } catch (err) {
      logger.warn({ err, workdir }, '[stopped-execution-sweep] residue sweep failed');
    }
  }
}
