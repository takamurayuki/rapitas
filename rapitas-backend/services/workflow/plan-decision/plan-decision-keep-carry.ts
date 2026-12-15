/**
 * plan-decision-keep-carry
 *
 * Remembers which decisions a person answered `keep` for, so a plan saved again
 * against the same decision set is not stopped by the same conflict (task 1894).
 * Not responsible for judging plans or for raising the question.
 */
import { prisma } from '../../../config/database';
import type { DecisionConflict } from './plan-decision-judge';
import { PLAN_DECISION_CHECKED_CAUSE, PLAN_DECISION_OVERRIDE_CAUSE } from './plan-decision-causes';

type TransitionDb = Pick<typeof prisma, 'workflowTransition'>;

function parseMeta(raw: string | null | undefined): Record<string, unknown> {
  try {
    const v = JSON.parse(raw ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Decision ids the latest recorded judgement of this plan and decision set
 * found conflicting — what a `keep` answers.
 *
 * @param db - Client to read with (the timeout path passes its own). / 読み取りに使うクライアント
 * @param taskId - Task being answered. / 対象タスク
 * @param planHash - Hash of the plan the question was about. / 質問時の計画のハッシュ
 * @param decisionsHash - Hash of the decision set. / 決定一覧のハッシュ
 * @returns Conflicting decision ids; empty when none are recorded. / 食い違った決定ID
 */
export async function readConflictedDecisionIds(
  db: TransitionDb,
  taskId: number,
  planHash: string,
  decisionsHash: string,
): Promise<string[]> {
  const rows = await db.workflowTransition.findMany({
    where: { taskId, cause: PLAN_DECISION_CHECKED_CAUSE },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, metadata: true },
  });
  for (const row of [...rows].sort((a, b) => b.id - a.id)) {
    const meta = parseMeta(row.metadata);
    if (meta.planHash !== planHash || meta.decisionsHash !== decisionsHash) continue;
    if (!Array.isArray(meta.conflicts) || meta.conflicts.length === 0) continue;
    return (meta.conflicts as DecisionConflict[])
      .map((c) => c.decisionId)
      .filter((id): id is string => typeof id === 'string');
  }
  return [];
}

/**
 * Remove the conflicts a person already kept for this exact decision set.
 *
 * NOTE: Keyed by decision set AND decision id, so a changed set (hash) or a
 * conflict with another decision is still reported. A read failure keeps every
 * conflict: the question stays rather than a conflict being silently dropped.
 *
 * @param taskId - Task being judged. / 対象タスク
 * @param decisionsHash - Hash of the current decision set. / 現在の決定一覧のハッシュ
 * @param conflicts - Conflicts the judgement found. / 判定が見つけた食い違い
 * @returns The conflicts still open. / 未解決の食い違い
 */
export async function dropKeptConflicts(
  taskId: number,
  decisionsHash: string,
  conflicts: DecisionConflict[],
): Promise<DecisionConflict[]> {
  try {
    const rows = await prisma.workflowTransition.findMany({
      where: { taskId, cause: PLAN_DECISION_OVERRIDE_CAUSE },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { metadata: true },
    });
    const kept = new Set<string>();
    for (const row of rows) {
      const meta = parseMeta(row.metadata);
      if (meta.decisionsHash !== decisionsHash || !Array.isArray(meta.conflictDecisionIds))
        continue;
      for (const id of meta.conflictDecisionIds) if (typeof id === 'string') kept.add(id);
    }
    return conflicts.filter((c) => !kept.has(c.decisionId));
  } catch {
    return conflicts;
  }
}
