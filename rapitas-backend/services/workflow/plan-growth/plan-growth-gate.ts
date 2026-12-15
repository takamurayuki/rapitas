/**
 * Plan Growth Gate
 *
 * The one check every plan approval path runs right before approving (task
 * 1622): auto-approval, the runner's auto-approval and the approve-plan button.
 * A version grown past its baseline is not approved unless a person approved
 * it from the UI, a person or the supervisor kept that very version on the
 * plan/decision question (task 1750), a person's or the supervisor's input
 * widened it (task 1776), or the model judged the growth a fix of the task's
 * purpose; otherwise it is kept on the plan and recorded (task 1899), or, once
 * carve-outs and kept growths total two, held for a person. Recording the baseline after an
 * approval is the caller's (recordPlanBaseline).
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { ANSWER_CAUSE, REVISION_CAUSE } from '../plan-decision/decision-timeline';
import {
  planFilesOf,
  planSha,
  readGrowthState,
  recordGrowthAllowed,
  recordGrowthJudged,
  type RecordedJudgement,
} from './plan-baseline';
import { recoverPendingCarveOutsInLock, withGrowthLock, type GrowthOrigin } from './plan-carve-out';
import { readKeptGrowths, recordGrowthKept } from './plan-growth-kept';
import { judgePlanGrowth } from './plan-growth-judge';
import { isKeepSelection, readKeptPlans } from './plan-keep-allowance';
import { isRequirementEvidenceGrowth } from './requirement-replan-origin';
import { judgePurposeDefect } from './purpose-defect-judge';

const log = createLogger('plan-growth-gate');

/** Cause of a hold; plan_created → plan_created. */
export const PLAN_GROWTH_HOLD_CAUSE = 'plan_growth_hold';
/** Carve-outs after which a further growth waits for a person (d4). */
export const MAX_CARVE_OUTS = 2;

/** Who is approving. */
export type GrowthApprover = 'system' | 'ui' | 'operator';

/** Verdict of evaluatePlanGrowth. */
export type PlanGrowthGateVerdict =
  | { verdict: 'pass'; content: string | null }
  | { verdict: 'carved'; followUpTaskIds: number[] }
  | { verdict: 'hold'; reason: 'replan_limit' | 'unreadable' }
  | { verdict: 'status_moved' };

/** Options of evaluatePlanGrowth. */
export interface PlanGrowthGateOptions {
  approver: GrowthApprover;
  redispatch: boolean;
  language?: 'ja' | 'en';
}

function parse(raw: string | null): Record<string, unknown> {
  try {
    const v = JSON.parse(raw ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// NOTE: Strict allow-lists: only a person or the supervisor (task 1776) may
// widen a plan. Delegated (Rapi) and auto-adopted inputs are deliberately absent.
const SCOPE_ANSWER_LABELS: ReadonlySet<string> = new Set(['ユーザー選択', 'オペレーター代理回答']);
const SCOPE_REVISION_SOURCES: ReadonlySet<string> = new Set(['ユーザー', 'オペレーター']);

/**
 * The latest scope-changing input since the last approval (d2), and whether a
 * person or the supervisor gave it (`byUser`). An unknown label is neither.
 */
async function readOrigin(taskId: number): Promise<{ origin: GrowthOrigin; byUser: boolean }> {
  const approved = await prisma.workflowTransition.findFirst({
    where: { taskId, toStatus: 'plan_approved' },
    orderBy: { id: 'desc' },
    select: { id: true },
  });
  const row = await prisma.workflowTransition.findFirst({
    where: {
      taskId,
      cause: { in: [ANSWER_CAUSE, REVISION_CAUSE] },
      ...(approved ? { id: { gt: approved.id } } : {}),
    },
    orderBy: { id: 'desc' },
    select: { cause: true, metadata: true },
  });
  if (!row) return { origin: { kind: 'none', label: null, text: '' }, byUser: false };
  const meta = parse(row.metadata);
  if (row.cause === REVISION_CAUSE) {
    const label = typeof meta.source === 'string' ? meta.source : null;
    const text = typeof meta.instruction === 'string' ? meta.instruction : '';
    const byUser = label !== null && SCOPE_REVISION_SOURCES.has(label);
    return { origin: { kind: 'revision', label, text }, byUser };
  }
  const label = typeof meta.sourceLabel === 'string' ? meta.sourceLabel : null;
  const answer = meta.operatorAnswer as { answer?: unknown } | undefined;
  const text = typeof answer?.answer === 'string' ? answer.answer : '';
  // NOTE: A `keep` allows only the version it kept (readKeptPlans), never as
  // user input: otherwise it would also allow a later rewrite.
  const byUser =
    label !== null && SCOPE_ANSWER_LABELS.has(label) && !isKeepSelection(meta.selections);
  return { origin: { kind: 'question_answer', label, text }, byUser };
}

async function recordHold(taskId: number, sha256: string, reason: string): Promise<void> {
  try {
    const last = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: PLAN_GROWTH_HOLD_CAUSE },
      orderBy: { id: 'desc' },
      select: { metadata: true },
    });
    const meta = parse(last?.metadata ?? null);
    if (meta.sha256 === sha256 && meta.reason === reason) return;
    await prisma.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'plan_created',
        actor: 'system',
        cause: PLAN_GROWTH_HOLD_CAUSE,
        phase: 'plan',
        metadata: JSON.stringify({ sha256, reason }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[plan-growth-gate] could not record the hold');
  }
}

function goalsOf(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((g): g is string => typeof g === 'string') : [];
  } catch {
    return [];
  }
}

async function evaluate(
  taskId: number,
  opts: PlanGrowthGateOptions,
): Promise<PlanGrowthGateVerdict> {
  await recoverPendingCarveOutsInLock(taskId).catch((err: unknown) => {
    log.warn({ err, taskId }, '[plan-growth-gate] recovery of a carve-out failed');
  });
  let read;
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        title: true,
        description: true,
        goals: true,
        workflowStatus: true,
        updatedAt: true,
      },
    });
    // A person's UI approval is never stopped (d7), not even by a row it cannot read.
    if (!task && opts.approver === 'ui') return { verdict: 'pass', content: null };
    // A task that moved on (bounced, split, approved) has nothing left to approve.
    if (!task || (opts.approver === 'system' && task.workflowStatus !== 'plan_created')) {
      return { verdict: 'status_moved' };
    }
    const { readWorkflowFile } = await import('../workflow-file-utils');
    const [content, state, origin, keptPlans, kept] = await Promise.all([
      readWorkflowFile(taskId, 'plan'),
      readGrowthState(taskId),
      readOrigin(taskId),
      readKeptPlans(taskId),
      readKeptGrowths(taskId),
    ]);
    // 読み取り関数はDB失敗や本文欠落をnullで返す。空の計画として承認しない。
    if (content == null) {
      return opts.approver === 'ui'
        ? { verdict: 'pass', content: null }
        : { verdict: 'hold', reason: 'unreadable' };
    }
    read = { task, content, state, origin, keptPlans, kept };
  } catch (err) {
    log.warn({ err, taskId }, '[plan-growth-gate] could not read the growth state');
    // d7: a person's UI approval goes through; anything else waits (d6).
    if (opts.approver === 'ui') return { verdict: 'pass', content: null };
    return { verdict: 'hold', reason: 'unreadable' };
  }
  const { task, content, state, origin, keptPlans, kept } = read;
  if (!state.baseline) return { verdict: 'pass', content };
  const sha256 = planSha(content);
  const growth = judgePlanGrowth({
    baselineFiles: state.baseline.files,
    allowedFiles: state.allowedFiles,
    currentFiles: planFilesOf(content),
    versionShasAfterBaseline: state.versionShasAfterBaseline,
    baselineSha: state.baseline.sha256,
  });
  if (!growth.grown) return { verdict: 'pass', content };
  const allow = async (basis: string, reason: string): Promise<PlanGrowthGateVerdict> => {
    await recordGrowthAllowed(taskId, { sha256, files: growth.added, basis, reason });
    return { verdict: 'pass', content };
  };
  if (opts.approver === 'ui') return allow('ui_approval', 'approved by a person from the UI');
  const keptBy = keptPlans.get(sha256);
  if (keptBy) return allow('plan_decision_keep', `question_answer: ${keptBy}`);
  if (origin.byUser) return allow('user_input', `${origin.origin.kind}: ${origin.origin.label}`);
  if (await isRequirementEvidenceGrowth(taskId, growth.added)) {
    return allow('requirement_replan_evidence', 'tests the requirement review asked for');
  }
  let judged: RecordedJudgement | undefined = state.judged.get(sha256);
  if (!judged) {
    judged = await judgePurposeDefect({
      title: task.title,
      description: task.description,
      goals: goalsOf(task.goals),
      addedFiles: growth.added,
      originText: origin.origin.text,
    });
    await recordGrowthJudged(taskId, { sha256, addedFiles: growth.added, ...judged });
  }
  if (judged.verdict === 'purpose_defect') return allow('purpose_defect', judged.reason);
  // NOTE: A grown plan used to be carved into a follow-up task; 17 of 18 carve-outs
  // were changed by the original task anyway and the follow-ups ended with no change
  // (task 1899). The growth now stays on the plan and is recorded as plan_growth_kept.
  if (kept.some((k) => k.sha256 === sha256)) {
    return allow('growth_kept', 'growth already kept on the plan'); // re-writes a lost allowance
  }
  // NOTE: Carve-outs recorded before task 1899 still count, so the limit stops at the same point.
  if (state.carveOuts.length + kept.length >= MAX_CARVE_OUTS) {
    await recordHold(taskId, sha256, 'replan_limit');
    return { verdict: 'hold', reason: 'replan_limit' };
  }
  try {
    await recordGrowthKept(taskId, {
      sha256,
      addedFiles: growth.added,
      baselineFiles: state.baseline.files,
    });
  } catch (err) {
    log.warn({ err, taskId }, '[plan-growth-gate] could not record the kept growth');
    return { verdict: 'hold', reason: 'unreadable' };
  }
  log.info(
    { taskId, reasons: growth.reasons, added: growth.added.length },
    '[plan-growth-gate] grown plan kept on the plan instead of carved out',
  );
  return allow('growth_kept', `kept within the limit: ${growth.reasons.join(',')}`);
}

/**
 * Judge the current plan against its baseline before an approval.
 *
 * @param taskId - Task being approved / 承認するタスク
 * @param opts - Approver, whether to redispatch the planner, language / 承認者・再依頼の要否・言語
 * @returns pass (approve; content is the judged plan), carved, hold or status_moved / 判定
 */
export function evaluatePlanGrowth(
  taskId: number,
  opts: PlanGrowthGateOptions,
): Promise<PlanGrowthGateVerdict> {
  return withGrowthLock(taskId, () => evaluate(taskId, opts));
}
