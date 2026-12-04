/**
 * plan-keep-allowance
 *
 * Reads the plan versions a person kept on the plan/decision question, so the
 * growth gate does not carve out what was just kept (task 1750). It judges no
 * growth and records nothing.
 */
import { prisma } from '../../../config';
import { REVISION_CAUSE } from '../plan-decision/decision-timeline';
import {
  PLAN_DECISION_OVERRIDE_CAUSE,
  PLAN_DECISION_QUESTION_ID,
} from '../plan-decision/plan-decision-causes';

// NOTE: Strict allow-list: only the user or the supervisor. A delegated or
// auto-adopted answer must keep its own label so that its keep is still checked.
const KEEP_SOURCE_LABELS = new Set(['ユーザー選択', 'オペレーター代理回答']);

function parse(raw: string | null): Record<string, unknown> {
  try {
    const v = JSON.parse(raw ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Whether recorded answer selections keep the plan on the decision question.
 *
 * @param selections - `metadata.selections` of an answer record. / 回答の選択
 * @returns True when the decision question was answered `keep`. / keep なら true
 */
export function isKeepSelection(selections: unknown): boolean {
  return (
    Array.isArray(selections) &&
    selections.some((s: unknown) => {
      const picked = s as { questionId?: unknown; selectedKey?: unknown } | null;
      return picked?.questionId === PLAN_DECISION_QUESTION_ID && picked.selectedKey === 'keep';
    })
  );
}

/**
 * Plan versions whose keep is still in force: given by an allowed source and
 * not followed by a revision request.
 *
 * @param taskId - Task being approved. / 承認するタスク
 * @returns Plan sha256 to the label of who kept it. / 計画の sha と回答元
 * @throws Whatever the database read throws — the gate must not guess. / DB読み取り失敗
 */
export async function readKeptPlans(taskId: number): Promise<Map<string, string>> {
  const [overrides, revision] = await Promise.all([
    prisma.workflowTransition.findMany({
      where: { taskId, cause: PLAN_DECISION_OVERRIDE_CAUSE },
      orderBy: { id: 'asc' },
      select: { id: true, metadata: true },
    }),
    prisma.workflowTransition.findFirst({
      where: { taskId, cause: REVISION_CAUSE },
      orderBy: { id: 'desc' },
      select: { id: true },
    }),
  ]);
  const kept = new Map<string, string>();
  for (const row of overrides) {
    if (revision && row.id < revision.id) continue;
    const { planHash, sourceLabel } = parse(row.metadata);
    if (typeof planHash !== 'string' || typeof sourceLabel !== 'string') continue;
    if (KEEP_SOURCE_LABELS.has(sourceLabel)) kept.set(planHash, sourceLabel);
  }
  return kept;
}
