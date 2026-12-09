/**
 * plan-decision-gate
 *
 * Decides whether the current plan may be approved given the operator's
 * decisions, reusing and recording judgements. Never changes task state —
 * raising the question is plan-decision-question's job.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import {
  collectOperatorDecisions,
  hashDecisions,
  hashText,
  type OperatorDecision,
} from './operator-decisions';
import {
  judgePlanAgainstDecisions,
  type DecisionConflict,
  type JudgeVerdict,
} from './plan-decision-judge';
import { PLAN_DECISION_CHECKED_CAUSE, PLAN_DECISION_OVERRIDE_CAUSE } from './plan-decision-causes';
import { dropKeptConflicts } from './plan-decision-keep-carry';

// Defined in the dependency-free module so the growth gate can read it.
export { PLAN_DECISION_OVERRIDE_CAUSE };

const log = createLogger('workflow:plan-decision-gate');

// Defined in the dependency-free module so the reuse reconciler can read it.
export { PLAN_DECISION_CHECKED_CAUSE };

/** Judgements without an answer after which a person is asked instead. */
export const MAX_INDETERMINATE = 3;

/**
 * `pass` approves; `hold` waits for a later attempt; `conflict` and `unjudged`
 * both need a person.
 */
export type PlanDecisionEvaluation =
  | { status: 'pass' }
  | { status: 'hold' }
  | {
      status: 'conflict' | 'unjudged';
      planHash: string;
      decisionsHash: string;
      conflicts: DecisionConflict[];
    };

interface Inputs {
  decisions: OperatorDecision[];
  plan: string;
  planHash: string;
  decisionsHash: string;
}

async function readInputs(taskId: number): Promise<Inputs | null> {
  const decisions = await collectOperatorDecisions(taskId);
  if (decisions.length === 0) return null;
  const row = await prisma.workflowFile.findFirst({
    where: { taskId, fileType: 'plan' },
    orderBy: { updatedAt: 'desc' },
    select: { content: true },
  });
  if (!row?.content) throw new Error('plan is unreadable');
  return {
    decisions,
    plan: row.content,
    planHash: hashText(row.content),
    decisionsHash: hashDecisions(decisions),
  };
}

interface HistoryEntry {
  cause: string;
  result?: string;
  conflicts: DecisionConflict[];
}

/** Overrides and judgements recorded for exactly this plan and decision set. */
async function readHistory(
  taskId: number,
  planHash: string,
  decisionsHash: string,
): Promise<HistoryEntry[]> {
  const rows = await prisma.workflowTransition.findMany({
    where: {
      taskId,
      cause: { in: [PLAN_DECISION_CHECKED_CAUSE, PLAN_DECISION_OVERRIDE_CAUSE] },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true, metadata: true },
  });
  const entries: HistoryEntry[] = [];
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata ?? '{}') as Record<string, unknown>;
      if (meta.planHash !== planHash || meta.decisionsHash !== decisionsHash) continue;
      entries.push({
        cause: row.cause,
        result: typeof meta.result === 'string' ? meta.result : undefined,
        conflicts: Array.isArray(meta.conflicts) ? (meta.conflicts as DecisionConflict[]) : [],
      });
    } catch (err) {
      log.warn({ err, taskId }, '[plan-decision-gate] unreadable history row ignored');
    }
  }
  return entries;
}

async function record(taskId: number, inputs: Inputs, verdict: JudgeVerdict): Promise<void> {
  const conflicts = verdict.result === 'conflict' ? verdict.conflicts : [];
  const notes = verdict.notes ?? [];
  const clip = <T extends { decisionQuote: string; planQuote: string }>(item: T) => ({
    ...item,
    decisionQuote: item.decisionQuote.slice(0, 300),
    planQuote: item.planQuote.slice(0, 300),
  });
  // 承認と再試行上限の根拠なので、保存失敗を握りつぶさず評価側へ返す。
  await prisma.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_created',
      toStatus: 'plan_created',
      actor: 'system',
      cause: PLAN_DECISION_CHECKED_CAUSE,
      phase: 'plan',
      metadata: JSON.stringify({
        result: verdict.result,
        planHash: inputs.planHash,
        decisionsHash: inputs.decisionsHash,
        decisions: inputs.decisions.map((d) => ({
          id: d.id,
          source: d.source,
          text: d.text.slice(0, 500),
          decidedAt: d.decidedAt,
          ...(d.estimated ? { estimated: true } : {}),
          ...(d.reason ? { reason: d.reason.slice(0, 500) } : {}),
        })),
        conflicts: conflicts.map(clip),
        ...(notes.length > 0 ? { notes: notes.map(clip) } : {}),
      }),
    },
  });
  if (notes.length > 0) {
    log.info(
      { taskId, notes: notes.map((n) => ({ kind: n.kind, decisionId: n.decisionId })) },
      '[plan-decision-gate] noted for the approver',
    );
  }
}

// The HTTP save and the CLI epilogue can ask about the same plan at once.
const inFlight = new Map<string, Promise<JudgeVerdict>>();
// DB復旧までは同じ判定の保存だけを再試行し、モデル呼び出しを増やさない。
const pendingRecords = new Map<number, { key: string; verdict: JudgeVerdict }>();

function judgeOnce(taskId: number, inputs: Inputs): Promise<JudgeVerdict> {
  const key = `${taskId}:${inputs.planHash}:${inputs.decisionsHash}`;
  const running = inFlight.get(key);
  if (running) return running;
  const started = (async () => {
    const pending = pendingRecords.get(taskId);
    const verdict =
      pending?.key === key
        ? pending.verdict
        : await judgePlanAgainstDecisions(inputs.plan, inputs.decisions);
    pendingRecords.set(taskId, { key, verdict });
    await record(taskId, inputs, verdict);
    if (pendingRecords.get(taskId)?.key === key) pendingRecords.delete(taskId);
    return verdict;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, started);
  return started;
}

async function evaluate(taskId: number): Promise<PlanDecisionEvaluation> {
  const inputs = await readInputs(taskId);
  if (!inputs) return { status: 'pass' };
  const { planHash, decisionsHash } = inputs;
  const history = await readHistory(taskId, planHash, decisionsHash);
  if (history.some((e) => e.cause === PLAN_DECISION_OVERRIDE_CAUSE)) return { status: 'pass' };

  const settled = history.find((e) => e.result === 'consistent' || e.result === 'conflict');
  const unanswered = history.filter((e) => e.result === 'indeterminate').length;
  let verdict: JudgeVerdict;
  if (settled?.result === 'consistent') verdict = { result: 'consistent' };
  else if (settled) verdict = { result: 'conflict', conflicts: settled.conflicts };
  else if (unanswered >= MAX_INDETERMINATE) {
    return { status: 'unjudged', planHash, decisionsHash, conflicts: [] };
  } else {
    verdict = await judgeOnce(taskId, inputs);
    // The plan or a decision may have changed while the model was thinking.
    const now = await readInputs(taskId);
    if (now?.planHash !== planHash || now.decisionsHash !== decisionsHash) {
      return { status: 'hold' };
    }
  }

  if (verdict.result === 'consistent') return { status: 'pass' };
  if (verdict.result === 'conflict') {
    // A keep already answered some of these conflicts for this decision set.
    const open = await dropKeptConflicts(taskId, decisionsHash, verdict.conflicts);
    if (open.length === 0) return { status: 'pass' };
    return { status: 'conflict', planHash, decisionsHash, conflicts: open };
  }
  return unanswered + 1 >= MAX_INDETERMINATE
    ? { status: 'unjudged', planHash, decisionsHash, conflicts: [] }
    : { status: 'hold' };
}

/**
 * Judge the saved plan against the operator's decisions. A task with no
 * decision passes without a model call or a transition. Any failure holds:
 * approving on missing information is the accident this gate exists to stop.
 *
 * @param taskId - Task sitting at plan_created. / plan_created のタスク
 * @returns The evaluation. / 評価結果
 */
export async function evaluatePlanDecisions(taskId: number): Promise<PlanDecisionEvaluation> {
  try {
    return await evaluate(taskId);
  } catch (err) {
    log.warn({ err, taskId }, '[plan-decision-gate] could not evaluate — holding approval');
    return { status: 'hold' };
  }
}
