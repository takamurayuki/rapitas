/**
 * ci-repair-preempt-state
 *
 * In-process marks for tasks asked to step aside so a red-CI repair runs first
 * (task 1554). Modelled on calendar-hold-state: losing the marks on a restart
 * only delays the repair (it still waits at priority 60), it never loses work.
 * Not responsible for deciding who to preempt (see ci-repair-admission).
 */

/** Lifecycle of one preemption: asked, parked at a phase boundary, or force-stopped. */
export type PreemptState = 'requested' | 'parked' | 'forced';

/** One preempted task and the repair it yields to. */
export interface PreemptMark {
  /** Task whose red-CI repair needs the slot. / 修正を待つタスク */
  repairTaskId: number;
  themeId: number;
  /** Epoch ms the preemption was requested. / 要求時刻 */
  requestedAt: number;
  state: PreemptState;
}

/**
 * How long a preempted task may keep running before its agent is stopped
 * (half of one 10–20 minute CI run). Override with RAPITAS_CI_REPAIR_PREEMPT_WAIT_MS.
 */
export const CI_REPAIR_PREEMPT_WAIT_MS =
  Number(process.env.RAPITAS_CI_REPAIR_PREEMPT_WAIT_MS) || 10 * 60_000;

const marks = new Map<number, PreemptMark>();

/**
 * Read the preemption mark of a task.
 *
 * @param taskId - Possibly preempted task. / 対象タスク
 * @returns The mark, or undefined. / 印（無ければ undefined）
 */
export function getPreemptMark(taskId: number): PreemptMark | undefined {
  return marks.get(taskId);
}

/**
 * Record (or overwrite) a task's preemption mark.
 *
 * @param taskId - Task yielding its slot. / 枠を譲るタスク
 * @param mark - Mark to store. / 保存する印
 */
export function setPreemptMark(taskId: number, mark: PreemptMark): void {
  marks.set(taskId, mark);
}

/**
 * Move an existing mark to a new state; no-op when the task has no mark.
 *
 * @param taskId - Preempted task. / 対象タスク
 * @param state - New state. / 新しい状態
 * @returns Whether a mark was updated. / 更新したか
 */
export function updatePreemptState(taskId: number, state: PreemptState): boolean {
  const mark = marks.get(taskId);
  if (!mark) return false;
  marks.set(taskId, { ...mark, state });
  return true;
}

/**
 * Remove a task's preemption mark.
 *
 * @param taskId - Task to clear. / 対象タスク
 * @returns The removed mark, if any. / 削除した印
 */
export function clearPreemptMark(taskId: number): PreemptMark | undefined {
  const mark = marks.get(taskId);
  marks.delete(taskId);
  return mark;
}

/**
 * Every mark, optionally limited to one theme.
 *
 * @param themeId - Theme filter. / テーマ
 * @returns [taskId, mark] pairs. / タスクIDと印の組
 */
export function listPreemptMarks(themeId?: number): Array<[number, PreemptMark]> {
  return [...marks.entries()].filter(([, m]) => themeId == null || m.themeId === themeId);
}

/** Test helper: drop every mark. */
export function __resetPreemptMarksForTests(): void {
  marks.clear();
}

/**
 * Whether a task currently yields its slot to an active CI repair: it parked
 * at a boundary (or was stopped at the ceiling) and the repair task still has
 * an active queue item. A mere `requested` task still runs and still counts.
 *
 * @param taskId - Task to check / 対象タスク
 * @param activeTaskIds - Tasks with a queued/running item / active な項目を持つタスク
 * @returns true while yielding / 譲っている最中なら true
 */
export function isYieldingForRepair(
  taskId: number,
  activeTaskIds: ReadonlySet<number> | readonly number[],
): boolean {
  const mark = marks.get(taskId);
  if (!mark || mark.state === 'requested') return false;
  const active = Array.isArray(activeTaskIds)
    ? activeTaskIds.includes(mark.repairTaskId)
    : (activeTaskIds as ReadonlySet<number>).has(mark.repairTaskId);
  return active;
}
