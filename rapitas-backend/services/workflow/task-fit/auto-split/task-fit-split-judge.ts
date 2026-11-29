/**
 * task-fit-split-judge
 *
 * Whether a task is split by purpose (#1614): its split history (a task a
 * split filed, or one already split) and the decision with its parts. Filing
 * lives in task-fit-split.ts.
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { TASK_FIT_CAUSES } from '../task-fit-apply';
import type { TaskFit } from '../task-fit';
import { decideTaskFitSplit, type TaskFitSplitDecision } from './task-fit-measure';
import { buildSplitParts, type DroppedDependency, type SplitPart } from './task-fit-split-parts';

const log = createLogger('task-fit-split-judge');

/** Start of the marker the first line of a follow-up's description carries. */
export const SPLIT_MARKER_PREFIX = '分割元: #';

/**
 * Whether a description is that of a task a split filed.
 *
 * @param description - Task description / タスクの説明
 * @returns True for a follow-up / 分割で作ったタスクなら true
 */
export function isSplitChild(description: string | null | undefined): boolean {
  return (description ?? '').includes(SPLIT_MARKER_PREFIX);
}

/**
 * Whether the task was split before. A read error counts as not split: the
 * markers still keep a second run from filing twice.
 *
 * @param taskId - Task id / タスクID
 * @returns True when a split was applied / 分割済みなら true
 */
export async function hasBeenSplit(taskId: number): Promise<boolean> {
  try {
    const row = await prisma.workflowTransition.findFirst({
      where: { taskId, cause: TASK_FIT_CAUSES.splitApplied },
      select: { id: true },
    });
    return row !== null && row !== undefined;
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit] could not read the split history — going on');
    return false;
  }
}

/** The split decision and its parts, ready for runTaskFitSplit. */
export interface AutoSplitJudgement {
  decision: TaskFitSplitDecision;
  parts: SplitPart[];
  droppedDependencies: DroppedDependency[];
}

/**
 * Decide the split of a task from its report.
 *
 * @param taskId - Task id / タスクID
 * @param description - Task description / タスクの説明
 * @param fit - The researcher's report / 調査の申告
 * @returns Decision and parts / 判定と部
 */
export async function judgeAutoSplit(
  taskId: number,
  description: string | null | undefined,
  fit: TaskFit,
): Promise<AutoSplitJudgement> {
  const child = isSplitChild(description);
  const decision = decideTaskFitSplit(fit, {
    isSplitChild: child,
    alreadySplit: !child && (await hasBeenSplit(taskId)),
  });
  if (decision.action !== 'split') return { decision, parts: [], droppedDependencies: [] };
  const built = buildSplitParts(fit, decision.groups);
  return { decision, parts: built.parts, droppedDependencies: built.droppedDependencies };
}
