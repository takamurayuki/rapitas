/**
 * task-update-data
 *
 * Turns an update input into the `task.update` arguments, including the record
 * of a description change. Not responsible for executing the write.
 */
import { scopeFieldsForWrite } from './task-spec-requirements';
import { buildDescriptionRecord } from '../workflow/plan-decision/description-record';
import type { UpdateTaskInput } from './task-mutation.types';

/** The task columns the update arguments depend on. */
export interface TaskBeforeUpdate {
  status: string;
  workflowStatus: string | null;
  updatedAt: Date;
  workspaceId: number | null;
  description: string | null;
}

/**
 * Build the update arguments.
 *
 * @param taskId - Task being updated / 更新するタスクID
 * @param fields - Requested changes / 更新内容
 * @param currentTask - Values read before the write / 更新前の値
 * @returns Arguments plus the completion facts the writer needs / 引数と完了情報
 */
export function buildTaskUpdate(
  taskId: number,
  fields: Omit<UpdateTaskInput, 'labelIds' | 'expectedCriteriaRevision'>,
  currentTask: TaskBeforeUpdate,
) {
  // NOTE: Nested in the same update, so the new text and its record cannot part.
  const descriptionRecord =
    fields.description !== undefined
      ? buildDescriptionRecord({
          before: currentTask.description,
          after: fields.description,
          source: 'task_update',
          workspaceId: currentTask.workspaceId,
        })
      : null;
  const reopening = currentTask.status === 'done' && fields.status === 'todo';
  const resumingFromDone = currentTask.status === 'done' && fields.status === 'in-progress';
  const leavingDone = reopening || resumingFromDone;
  // NOTE: notes stage 1 — one time for completedAt, updatedAt and the deliverable record.
  const completing = fields.status === 'done' && currentTask.status !== 'done';
  const completionAt = new Date();

  // NOTE: completing a task used to bump the daily StudyStreak row here. The
  // learning features were removed, and the dashboard counts completions
  // straight from Task.completedAt rather than from a streak table.
  const updateArgs = {
    where: {
      id: taskId,
      ...((fields.status === 'blocked' || leavingDone) && { updatedAt: currentTask.updatedAt }),
    },
    data: {
      // Make a manual re-block a new revision even within the same millisecond.
      ...(fields.status === 'blocked' && {
        updatedAt: new Date(Math.max(Date.now(), currentTask.updatedAt.getTime() + 1)),
      }),
      ...(fields.title && { title: fields.title }),
      ...(fields.description !== undefined && { description: fields.description }),
      ...(descriptionRecord && { workflowTransitions: { create: descriptionRecord } }),
      ...(fields.themeId !== undefined && { themeId: fields.themeId }),
      ...(fields.status && { status: fields.status }),
      ...(fields.status === 'done' && { completedAt: completionAt }),
      ...(completing && { updatedAt: completionAt }),
      // Reopening must not leave a terminal workflow badge/state behind.
      // Retain artifacts; normal file-save guards validate their reuse.
      ...(leavingDone && { completedAt: null }),
      ...(reopening && {
        startedAt: null,
        ...(currentTask.workflowStatus === 'completed' && { workflowStatus: 'draft' }),
      }),
      // Keep workflowStatus in lock-step when a workflow task is marked done.
      // The card badge reads workflowStatus, so a task completed via the kanban
      // (or any path through updateTask) would otherwise still show "進行中"
      // because only `status` flipped to done. Only touch genuine workflow tasks
      // (workflowStatus set) that aren't already completed; leave plain tasks be.
      ...(fields.status === 'done' &&
        currentTask?.workflowStatus &&
        currentTask.workflowStatus !== 'completed' && { workflowStatus: 'completed' }),
      ...(fields.status === 'in-progress' &&
        currentTask?.status !== 'in-progress' && { startedAt: new Date() }),
      ...(fields.priority && { priority: fields.priority }),
      ...(fields.labels && { labels: fields.labels }),
      ...(fields.estimatedHours !== undefined && { estimatedHours: fields.estimatedHours }),
      ...(fields.actualHours !== undefined && { actualHours: fields.actualHours }),
      ...(fields.dueDate !== undefined && {
        dueDate: fields.dueDate ? new Date(fields.dueDate) : null,
      }),
      ...(fields.startedAt !== undefined && {
        startedAt: fields.startedAt ? new Date(fields.startedAt) : null,
      }),
      ...(fields.subject !== undefined && { subject: fields.subject }),
      ...(fields.projectId !== undefined && { projectId: fields.projectId }),
      ...(fields.milestoneId !== undefined && { milestoneId: fields.milestoneId }),
      ...(fields.autoApprovePlan !== undefined && { autoApprovePlan: fields.autoApprovePlan }),
      ...(fields.isProtected !== undefined && { isProtected: fields.isProtected }),
      ...(fields.autoRunExcluded !== undefined && { autoRunExcluded: fields.autoRunExcluded }),
      ...scopeFieldsForWrite(fields), // 範囲外・成果物 (#1555)
      // NOTE: goals / constraints / acceptanceCriteria were written above by
      // writeTaskCriteria — never here, where the jury lock is not checked.
    },
  };
  return { updateArgs, completing, completionAt };
}
