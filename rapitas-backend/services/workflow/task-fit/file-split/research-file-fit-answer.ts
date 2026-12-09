/**
 * research-file-fit-answer
 *
 * Runs the research-time file check that a criteria or design question held
 * back (#1632), once the answer has settled the criteria, before the task is
 * resumed. Not responsible for applying the criteria or design answer itself
 * (research-criteria-review.ts) or for the resume. A PR conflict-resolution
 * task is never judged by its files (#1856).
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { isConflictResolutionTask } from '../../../github/conflict-task-identity';
import { readWorkflowFile } from '../../workflow-file-utils';
import { extractTaskFit } from '../task-fit';
import {
  reconfirmStoredFileFit,
  resolveResearchFileFit,
  type ResearchFileFit,
} from './research-file-fit';

const log = createLogger('task-fit-research-file-fit-answer');

/** Input to {@link applyPendingResearchFileFit}. */
export interface PendingResearchFileFitInput {
  taskId: number;
  meta: Record<string, unknown> | null | undefined;
  /** Recorded on the resolved question when the size question takes over. */
  resolvedMetadata: Record<string, unknown>;
}

/**
 * Judge the task by its declared files after the answer. A split is filed
 * while the task still waits; a case that needs a person replaces the
 * answered question with the size question. The settings and the report are
 * read again now, so a mode changed while waiting is honoured, and a question
 * saved before #1632 (no `fileFitPending`) is covered too. The caller holds
 * the lifecycle lock and has claimed the question. When the report cannot
 * be read, the input the question kept is judged instead.
 *
 * @param input - Task, the answered question and what to record / タスクと回答した質問
 * @returns True when the task now waits on the size question / 大きさの質問に切り替えたら true
 * @throws When the split or the question switch cannot be written / 分割・切替の保存失敗
 */
export async function applyPendingResearchFileFit(
  input: PendingResearchFileFitInput,
): Promise<boolean> {
  const { taskId, meta } = input;
  if (meta?.previousStatus !== 'research_done') return false;
  // NOTE: A question that kept `fileFitPending` must not resume unjudged when
  // the report cannot be read now (readWorkflowFile turns a DB error into
  // null): the kept input is judged instead, and a failed task read fails the
  // answer so it can be given again. Only a question saved before #1632 has
  // nothing to fall back on and resumes as before.
  const pending = meta.fileFitPending ?? null;
  let fileFit: ResearchFileFit | null;
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        title: true,
        githubPrId: true,
        workflowMode: true,
        theme: { select: { isDevelopment: true } },
      },
    });
    if (!task?.theme?.isDevelopment || isConflictResolutionTask(task)) return false;
    const researchMd = await readWorkflowFile(taskId, 'research').catch(() => null);
    fileFit = researchMd
      ? await resolveResearchFileFit({
          researchMd,
          fit: extractTaskFit(researchMd),
          workflowMode: task.workflowMode,
        })
      : pending !== null
        ? await reconfirmStoredFileFit(pending, task.workflowMode)
        : null;
  } catch (err) {
    if (pending) throw err;
    log.warn({ err, taskId }, '[task-fit] pending file check unreadable — resuming as before');
    return false;
  }
  if (!fileFit) return false;
  // NOTE: Not fail-open past this point: a failed split or question switch
  // must not resume the task unjudged. The answer fails and can be given
  // again (the claim only touched updatedAt; filed parts are reused).
  const { settleResearchByFiles } = await import('./file-split-settle');
  return settleResearchByFiles(taskId, fileFit, {
    resolvedMetadata: { ...input.resolvedMetadata, fileFitPending: pending },
  });
}
