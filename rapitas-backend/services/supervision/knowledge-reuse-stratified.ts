/**
 * KnowledgeReuseStratified
 *
 * The knowledge-reuse difference stratified by Task.workflowMode, so that the
 * mode mix (lightweight tasks are sent back less often) does not pass for an
 * effect of the case. Recorded next to the crude difference; it takes no part
 * in judging sufficiency.
 */
import { prisma } from '../../config/database';
import type { TaskOutcome } from './knowledge-reuse-evaluator';

export interface StratifiedKnowledgeEffect {
  /** Mantel-Haenszel weighted risk difference; null when no stratum has both groups. */
  stratifiedEffectSize: number | null;
  /** Number of strata that had both groups. */
  strataUsed: number;
}

/**
 * Combines the per-mode differences with weights a*b/(a+b). Pure.
 *
 * @param outcomes - One entry per task with a determined outcome. / 結果が判明したタスク一覧
 * @param treatments - taskId → whether the planner context carried a CBR case. / タスクID→類似ケース注入有無
 * @param modes - taskId → workflowMode; missing or null falls in 'unknown'. / タスクID→作業モード
 * @returns The stratified difference and the strata used. / 層別の差と使った層の数
 */
export function computeStratifiedKnowledgeEffect(
  outcomes: TaskOutcome[],
  treatments: Map<number, boolean>,
  modes: Map<number, string | null>,
): StratifiedKnowledgeEffect {
  const strata = new Map<string, { nA: number; successA: number; nB: number; successB: number }>();
  for (const o of outcomes) {
    const hadCase = treatments.get(o.taskId);
    if (hadCase === undefined) continue; // same exclusion as the crude comparison
    const mode = modes.get(o.taskId) ?? 'unknown';
    const s = strata.get(mode) ?? { nA: 0, successA: 0, nB: 0, successB: 0 };
    strata.set(mode, s);
    if (hadCase) {
      s.nA += 1;
      if (o.success) s.successA += 1;
    } else {
      s.nB += 1;
      if (o.success) s.successB += 1;
    }
  }
  let weighted = 0;
  let totalWeight = 0;
  let strataUsed = 0;
  for (const { nA, successA, nB, successB } of strata.values()) {
    if (nA === 0 || nB === 0) continue;
    const weight = (nA * nB) / (nA + nB);
    weighted += weight * (successA / nA - successB / nB);
    totalWeight += weight;
    strataUsed += 1;
  }
  return {
    // Rounded only here: rounding each stratum first would shift the third decimal.
    stratifiedEffectSize:
      strataUsed > 0 ? Math.round((weighted / totalWeight) * 1000) / 1000 : null,
    strataUsed,
  };
}

/**
 * Reads the current workflowMode of the given tasks. Read errors propagate, so
 * the evaluation pass records nothing rather than an uncomputed value.
 *
 * @param taskIds - Tasks whose treatment is known. / 処置が判明したタスク
 * @returns taskId → workflowMode / タスクID→作業モード
 * @throws {Error} When the task read fails. / タスクの読み取りに失敗した場合
 */
export async function gatherTaskWorkflowModes(
  taskIds: number[],
): Promise<Map<number, string | null>> {
  if (taskIds.length === 0) return new Map();
  const rows = await prisma.task.findMany({
    where: { id: { in: taskIds } },
    select: { id: true, workflowMode: true },
  });
  return new Map(rows.map((r) => [r.id, r.workflowMode]));
}
