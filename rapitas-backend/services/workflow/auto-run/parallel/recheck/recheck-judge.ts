/**
 * recheck-judge
 *
 * Judges one candidate against a list of running tasks with the existing pair
 * rules and turns the first refusal into the reason to hold (task 1572; moved
 * out of recheck-gate for task 1574 so the slot gate shares it). Not
 * responsible for choosing opponents or recording holds.
 */
import type { ParallelVerdict } from '../parallel-types';
import type { RecheckOpponent } from './recheck-opponents';
import type { HoldInput } from './recheck-hold';
import type { RecheckGateDeps } from './recheck-gate';

/** What the loop needs besides the opponents. */
export interface JudgeContext {
  judge: RecheckGateDeps['judge'];
  prisma: unknown;
  taskId: number;
  cwd: string | null;
  readPlan: (taskId: number) => Promise<string | null>;
}

/**
 * First collision of the candidate with the opponents, or null when none.
 *
 * @param ctx - Candidate and readers / 候補と読み取り
 * @param opponents - Running tasks to compare with / 比較相手
 * @returns Hold input of the first refusal / 最初に落ちた判定の保留内容
 */
export async function findCollision(
  ctx: JudgeContext,
  opponents: RecheckOpponent[],
): Promise<HoldInput | null> {
  const { prisma, taskId, cwd, readPlan } = ctx;
  const rules = await import('../parallel-safety-rules');
  const candFiles = rules.collectPlanFiles(await readPlan(taskId));
  for (const o of opponents) {
    const verdict = await ctx.judge(prisma, o, taskId, cwd, readPlan).catch(
      (err): ParallelVerdict => ({
        ok: false,
        reason: 'judge_failed',
        detail: err instanceof Error ? err.message : String(err),
      }),
    );
    if (verdict.ok) continue;
    const actFiles = rules.collectPlanFiles(await readPlan(o.taskId));
    const files =
      verdict.reason === 'file_overlap'
        ? rules.overlappingEntries(candFiles, actFiles)
        : verdict.reason === 'conflict_prone_file'
          ? [...new Set(rules.blockingConflictProneHits(candFiles, actFiles).map((h) => h.file))]
          : [];
    return {
      opponentTaskId: o.taskId,
      reason: verdict.reason,
      detail: verdict.detail,
      files,
      // A lookup error is not a wait on the opponent; let the backstop see it.
      exempt: verdict.reason !== 'judge_failed',
    };
  }
  return null;
}
