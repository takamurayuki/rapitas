/**
 * no-change-shortcut/preflight-sweep
 *
 * Preflight's two hooks for the shortcut (task 2023): settling a marker left by
 * an interrupted or unfinished verify run, and entering the shortcut after
 * research. Not responsible for judging the verify report.
 */
import { prisma } from '../../../config';
import type { ResolvedTask } from '../workflow-orchestrator-preflight';
import type { RoleTransition } from '../workflow-types';
import { isVerifyReviewPending } from '../verify-review-pending';
import { canStartVerifier, checkShortcutEligibility, hasNoPublishableChange } from './eligibility';
import {
  NO_CHANGE_SHORTCUT_STARTED_CAUSE,
  NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE,
  readMetadata,
  readShortcutState,
  startShortcut,
  type ShortcutState,
} from './state';
import { finishWithdraw, withdrawShortcut } from './withdraw';

/** Rows that mean another owner will move the task on. */
const WAITING_CAUSES = ['verify_passed_awaiting_ci', 'verify_awaiting_required_merge'];
const DEFERRED_CAUSE = 'verifier_eligibility_deferred';
const VERIFIER_MODES = ['workflow-verifier', 'workflow-auto_verifier'];

/** A row left `running` by a restart counts too: preflight runs under the task's lock. */
async function ranVerifier(taskId: number, state: ShortcutState): Promise<boolean> {
  const { taskExecutionFilter } = await import('../auto-run/task-execution-sessions');
  const ofTask = await taskExecutionFilter(prisma, taskId, { mode: { in: VERIFIER_MODES } });
  if (!ofTask) return false;
  const run = await prisma.agentExecution.findFirst({
    where: { ...ofTask, createdAt: { gte: state.startedAt } },
    select: { id: true },
  });
  return run !== null;
}

/** Redo the archive of a withdrawal that stopped before finishing it. */
async function redoArchive(taskId: number): Promise<void> {
  // Same rule as readShortcutState: no transition log, nothing was ever withdrawn.
  if (!prisma.workflowTransition?.findFirst) return;
  const latest = await prisma.workflowTransition.findFirst({
    where: {
      taskId,
      cause: { in: [NO_CHANGE_SHORTCUT_STARTED_CAUSE, NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE] },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true, metadata: true },
  });
  if (latest?.cause !== NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE) return;
  if (readMetadata(latest.metadata).filesArchived === false)
    await finishWithdraw(taskId, { resume: false });
}

/** Null when the marker is left alone, else why it has to go. */
async function reasonToWithdraw(
  task: ResolvedTask,
  state: ShortcutState,
  status: string,
  modeTransitions: Record<string, RoleTransition>,
): Promise<string | null> {
  if (status === 'awaiting_question' || status === 'completed') return null;
  if (task.haltReason === 'awaiting_review_decision') return null;
  if (isVerifyReviewPending(task.id)) return null;
  const latest = await prisma.workflowTransition.findFirst({
    where: { taskId: task.id, id: { gte: state.startedId } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true },
  });
  const cause = latest?.cause ?? '';
  if (cause === DEFERRED_CAUSE && task.haltReason == null) return null;
  if (WAITING_CAUSES.includes(cause)) return null;
  if (status !== 'in_progress' && status !== 'verify_done') return `sweep:${status}`;
  if (await ranVerifier(task.id, state)) return 'sweep:verifier_ran';
  // Started but never dispatched: resume only while the entry conditions still hold.
  const resumable =
    (await hasNoPublishableChange(task)) && (await canStartVerifier(task.id, modeTransitions));
  return resumable ? null : 'sweep:no_longer_eligible';
}

/**
 * Settle a marker before the next phase is chosen.
 *
 * @param task - Task as loaded by preflight; updated in place on withdrawal / 取り下げたら更新する
 * @param modeTransitions - Transition table of the task's mode / 遷移表
 * @throws Propagates a failed marker read, so no phase starts on an unknown state. / 読み取り失敗は伝播
 */
export async function settleShortcutAtPreflight(
  task: ResolvedTask,
  modeTransitions: Record<string, RoleTransition>,
): Promise<void> {
  const state = await readShortcutState(prisma, task.id);
  if (!state) return redoArchive(task.id);
  const status = task.workflowStatus ?? 'draft';
  const trigger = await reasonToWithdraw(task, state, status, modeTransitions);
  if (!trigger) return;
  if (!(await withdrawShortcut(task.id, trigger, { resume: false }))) return;
  const fresh = await prisma.task.findUnique({
    where: { id: task.id },
    select: { status: true, workflowStatus: true, updatedAt: true },
  });
  if (fresh) Object.assign(task, fresh);
}

/**
 * Enter the shortcut when research declared "no change needed".
 *
 * @param task - Task at research_done / 調査が終わったタスク
 * @param modeTransitions - Transition table of the task's mode / 遷移表
 * @returns `entered` with the verify transition, `lost` when the task changed meanwhile, or null / 結果
 */
export async function enterShortcutIfEligible(
  task: ResolvedTask,
  modeTransitions: Record<string, RoleTransition>,
): Promise<{ kind: 'entered'; transition: RoleTransition } | { kind: 'lost' } | null> {
  const eligible = await checkShortcutEligibility(task, modeTransitions);
  if (!eligible) return null;
  const started = await startShortcut(prisma, {
    taskId: task.id,
    researchSha256: eligible.researchSha256,
    expectedUpdatedAt: task.updatedAt,
    verifierRole: eligible.transition.role,
  });
  if (!started) return { kind: 'lost' };
  task.workflowStatus = 'in_progress';
  return { kind: 'entered', transition: eligible.transition };
}
