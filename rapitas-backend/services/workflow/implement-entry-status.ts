/**
 * implement-entry-status
 *
 * Decides which workflowStatus re-runs the implementer for a task: the status the
 * task's MODE dispatches the implementer from.
 * Not responsible for writing the status.
 */

/** What the decision reads. */
export interface ImplementEntryDeps {
  /** The task's workflowMode, or null when the task is missing. */
  readMode(taskId: number): Promise<string | null>;
  /** Whether the mode has a plan phase. */
  modeIncludesPlan(mode: string | null): Promise<boolean>;
  /** Whether a plan.md row exists for the task. */
  hasPlan(taskId: number): Promise<boolean>;
}

/**
 * Resolve the implementer's entry status.
 *
 * NOTE: A plan.md row alone does not mean `plan_approved`. A task that was reset and
 * re-scored as lightweight keeps its old plan.md, and a lightweight mode has no
 * `plan_approved` transition: the runner refuses the phase, cancels the queue item and
 * the scheduler enqueues it again (task 1951, 2026-12-17: about 190 enqueue-cancel
 * rounds in 50 minutes after a self-check hold sent it to `plan_approved`).
 *
 * @param taskId - Task id / タスクID
 * @param deps - Readers of the mode and the plan / モードと計画の読み取り
 * @returns `plan_approved` only when the mode has a plan phase and a plan exists / 戻す先の状態
 */
export async function resolveImplementEntry(
  taskId: number,
  deps: ImplementEntryDeps,
): Promise<'plan_approved' | 'research_done'> {
  if (!(await deps.hasPlan(taskId))) return 'research_done';
  // An unreadable mode keeps the plan-based answer: it was right for every task whose
  // mode did not change, and a wrong `research_done` would skip an approved plan's entry.
  const includesPlan = await deps
    .readMode(taskId)
    .then((mode) => deps.modeIncludesPlan(mode))
    .catch(() => true);
  return includesPlan ? 'plan_approved' : 'research_done';
}

/**
 * Whether a workflow mode has a plan phase, from the stored mode settings.
 *
 * @param mode - The task's workflowMode / タスクのモード
 * @returns true when the mode dispatches the implementer from plan_approved / 計画の段階があるか
 */
export async function modeIncludesPlanFromDb(mode: string | null): Promise<boolean> {
  const { getModeSettings } = await import('./workflow-mode-config');
  const { narrowWorkflowMode } = await import('./workflow-types.guards.generated');
  return (await getModeSettings(narrowWorkflowMode(mode))).includePlan;
}

/**
 * The same decision with the database-backed readers.
 *
 * @param taskId - Task id / タスクID
 * @returns The status to bounce to / 戻す先の状態
 */
export async function resolveImplementEntryFromDb(
  taskId: number,
): Promise<'plan_approved' | 'research_done'> {
  const { prisma } = await import('../../config/database');
  return resolveImplementEntry(taskId, {
    hasPlan: async (id) =>
      !!(await prisma.workflowFile.findFirst({
        where: { taskId: id, fileType: 'plan' },
        select: { id: true },
      })),
    readMode: async (id) =>
      (await prisma.task.findUnique({ where: { id }, select: { workflowMode: true } }))
        ?.workflowMode ?? null,
    modeIncludesPlan: modeIncludesPlanFromDb,
  });
}
