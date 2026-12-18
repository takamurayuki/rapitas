/**
 * no-change-shortcut/eligibility
 *
 * The conditions under which a researched task may skip planner and implementer
 * (task 2023). Anything that cannot be confirmed makes the task ineligible, so
 * it takes the normal path. Not responsible for starting or withdrawing.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import type { RoleTransition } from '../workflow-types';
import { readWorkflowFile } from '../workflow-file-utils';
import { readNoChangeDeclaration } from './declaration';
import { hasUsedResearch, sha256Of } from './state';

const log = createLogger('no-change-shortcut:eligibility');

type EligibleTask = { id: number; githubPrId?: number | null };

/** Read-only roles: they run without a task worktree, so they record none. */
const INVESTIGATION_MODES = ['workflow-researcher', 'workflow-planner'];

/**
 * @param taskId - Task / タスクID
 * @returns True when the recorded worktree reads as having no difference, or when no run that
 *   could write ever existed / 差分が無いと読めたか、書き込みができる実行が一度も無いとき
 */
export async function isWorktreeUnchanged(taskId: number): Promise<boolean> {
  // NOTE: A newer run that could write but recorded no worktree must not fall back to an
  // older one, so only unrecorded investigation runs are skipped.
  const session = await prisma.agentSession.findFirst({
    where: {
      config: { taskId },
      OR: [
        { worktreePath: { not: null } },
        { mode: null },
        { mode: { notIn: INVESTIGATION_MODES } },
      ],
    },
    // `id` decides between runs stamped with the same instant.
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { worktreePath: true },
  });
  // Only unrecorded investigation runs exist: nothing could have changed a file (the answer to
  // design:shortcut-without-worktree). A task with no run at all is not confirmed.
  if (!session) {
    const ran = await prisma.agentSession.findFirst({
      where: { config: { taskId } },
      select: { id: true },
    });
    return ran !== null;
  }
  // A run that could write but recorded nothing leaves unpublished commits possible.
  if (!session.worktreePath) return false;
  const { resolvePreferredBaseBranch } = await import('../../task/task-resolver');
  const { readDiffState } =
    await import('../../agents/verification/check-catalog/no-change-checks');
  const base = await resolvePreferredBaseBranch(taskId);
  return (await readDiffState(session.worktreePath, base)).state === 'empty';
}

/**
 * No PR, and the recorded worktree has no difference.
 *
 * @param task - Task / タスク
 * @returns False when either cannot be confirmed / 確かめられなければ false
 */
export async function hasNoPublishableChange(task: EligibleTask): Promise<boolean> {
  if (task.githubPrId != null) return false;
  const { taskHasLinkedPr } = await import('../workflow-cli-executor-helpers');
  if (await taskHasLinkedPr(task.id)) return false;
  return isWorktreeUnchanged(task.id);
}

/**
 * Nothing to wait for, and the mode has a verify phase.
 *
 * @param taskId - Task / タスクID
 * @param modeTransitions - Transition table / 遷移表
 * @returns The verify transition, or null / 確認の遷移か null
 */
export async function canStartVerifier(
  taskId: number,
  modeTransitions: Record<string, RoleTransition>,
): Promise<RoleTransition | null> {
  const verify = modeTransitions.in_progress;
  if (!verify) return null;
  const { refuseWhilePrerequisitesOpen } = await import('../workflow-prerequisites-gate');
  const waiting = await refuseWhilePrerequisitesOpen(taskId, 'implementer', 'research_done');
  return waiting ? null : verify;
}

/**
 * All conditions for entering the shortcut.
 *
 * @param task - Task at research_done / 調査が終わったタスク
 * @param modeTransitions - Transition table of the task's mode / 遷移表
 * @returns The research hash and verify transition, or null / 入れるときだけ値
 */
export async function checkShortcutEligibility(
  task: EligibleTask,
  modeTransitions: Record<string, RoleTransition>,
): Promise<{ researchSha256: string; transition: RoleTransition } | null> {
  try {
    const research = await readWorkflowFile(task.id, 'research');
    if (!research || readNoChangeDeclaration(research) !== 'declared') return null;
    const researchSha256 = sha256Of(research);
    if (await hasUsedResearch(prisma, task.id, researchSha256)) return null;
    if (!(await hasNoPublishableChange(task))) return null;
    const transition = await canStartVerifier(task.id, modeTransitions);
    return transition ? { researchSha256, transition } : null;
  } catch (err) {
    // Unreadable is not "eligible": the task takes the normal path.
    log.warn({ err, taskId: task.id }, 'No-change shortcut eligibility could not be read');
    return null;
  }
}
