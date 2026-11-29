/**
 * file-split-answer
 *
 * Applies a person's answer to the question about a split by file count
 * (#1632). Not responsible for asking (file-split-question.ts) or for the
 * competing-answer guards (the resume dispatch).
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { readWorkflowFile, writeWorkflowFile } from '../../workflow-file-utils';
import { persistPlanRevisionCore } from '../../plan-revision-persistence';
import { TASK_FIT_CAUSES, withDecisions } from '../task-fit-apply';
import type { TaskFitMetrics } from '../auto-split/task-fit-measure';
import { noteSplitFailure, runTaskFitSplit } from '../auto-split/task-fit-split';
import { toSplitParts, type SplitPart } from '../auto-split/task-fit-split-parts';
import { FILE_SPLIT_BASIS } from './file-split-causes';
import { FILE_SPLIT_QUESTION_ID, type FileSplitAsk } from './file-split-question';
import { splitAfterPlan } from './plan-rollback';

const log = createLogger('task-fit-file-split-answer');

/** What a person can answer. */
export type FileSplitChoice = 'split' | 'keep' | 'revise';

type Meta = Record<string, unknown> | null | undefined;

const storedOf = (meta: Meta) =>
  (meta?.fileSplit ?? {}) as Partial<FileSplitAsk> & { parts?: SplitPart[] };

/**
 * The choice an answer makes, among those the question offered. Only a person's
 * selection counts: free text is never read as "keep".
 *
 * @param input - Actor, selections and the question metadata / 回答と質問の情報
 * @returns The choice, or null when the answer cannot be applied / 適用できなければ null
 */
export function readFileSplitChoice(input: {
  actor: string;
  selections?: { questionId: string; selectedKey: string | null }[];
  meta: Meta;
}): FileSplitChoice | null {
  if (input.actor !== 'user') return null;
  const key = input.selections?.find((s) => s.questionId === FILE_SPLIT_QUESTION_ID)?.selectedKey;
  const parts = storedOf(input.meta).parts;
  const offered = Array.isArray(parts) && parts.length >= 2 ? 'split' : 'revise';
  return key === 'keep' || key === offered ? (key as FileSplitChoice) : null;
}

const resolvedRow = (
  taskId: number,
  toStatus: string,
  metadata: Record<string, unknown>,
) => ({
  taskId,
  fromStatus: 'awaiting_question',
  toStatus,
  actor: 'user',
  cause: 'question_resolved',
  phase: toStatus === 'plan_created' ? 'plan' : 'research',
  metadata: JSON.stringify(metadata),
});

/** Leave the pause, recording the answer (and a "keep") in the same transaction. */
function leavePause(
  taskId: number,
  toStatus: 'plan_created' | 'research_done',
  metadata: Record<string, unknown>,
  declined = false,
) {
  return prisma.$transaction(async (tx) => {
    const moved = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: 'awaiting_question' },
      data: { workflowStatus: toStatus, updatedAt: new Date() },
    });
    if (moved.count !== 1) return null;
    if (declined) {
      await tx.workflowTransition.create({
        data: {
          taskId,
          fromStatus: toStatus,
          toStatus,
          actor: 'user',
          cause: TASK_FIT_CAUSES.splitDeclined,
          phase: toStatus === 'plan_created' ? 'plan' : 'research',
          metadata: JSON.stringify({ basis: FILE_SPLIT_BASIS }),
        },
      });
    }
    await tx.workflowTransition.create({ data: resolvedRow(taskId, toStatus, metadata) });
    return toStatus;
  });
}

// A resumed task must not stay at todo (same backstop as the other answers).
const resumeTodo = (taskId: number) =>
  prisma.task.updateMany({ where: { id: taskId, status: 'todo' }, data: { status: 'in-progress' } });

async function revise(
  taskId: number,
  previousStatus: 'plan_created' | 'research_done',
  answer: string | undefined,
  metadata: Record<string, unknown>,
): Promise<'research_done' | null> {
  const instruction = `大きさの確認への回答により、範囲と分け方の見直しが要求されました。回答本文: ${answer?.trim() || 'なし'}`;
  if (previousStatus === 'research_done') {
    // A lightweight task has no planner: every later role reads the description.
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { description: true },
    });
    await prisma.task.update({
      where: { id: taskId },
      data: {
        description: withDecisions(task?.description ?? '', [
          { summary: '大きさの確認', text: instruction },
        ]),
      },
    });
    return (await leavePause(taskId, 'research_done', metadata)) ? 'research_done' : null;
  }
  const task = await prisma.task.findUnique({ where: { id: taskId }, select: { updatedAt: true } });
  if (!task) return null;
  await persistPlanRevisionCore(prisma, {
    taskId,
    expectedUpdatedAt: task.updatedAt,
    expectedWorkflowStatus: 'awaiting_question',
    instruction,
    source: 'ユーザー',
    extraMetadata: { routing: 'revision', routingReason: 'file_split_revise' },
  });
  await prisma.workflowTransition.create({
    data: resolvedRow(taskId, 'research_done', metadata),
  });
  return 'research_done';
}

/** Input to {@link applyFileSplitAnswer}. */
export interface ApplyFileSplitAnswerInput {
  taskId: number;
  choice: FileSplitChoice;
  answer?: string;
  meta: Meta;
  /** Merged into the `question_resolved` metadata. */
  extraMetadata?: Record<string, unknown>;
}

/**
 * Apply a person's choice. The caller holds the task lifecycle lock and has
 * claimed the question.
 *
 * @param input - Task, choice and the question metadata / タスク・選択・質問の情報
 * @returns The resulting status, or null when the pause was already left / 先に進んでいれば null
 * @throws Whatever a database write throws / 保存失敗
 */
export async function applyFileSplitAnswer(
  input: ApplyFileSplitAnswerInput,
): Promise<'plan_created' | 'research_done' | null> {
  const { taskId, choice, answer, meta } = input;
  const previousStatus = meta?.previousStatus === 'research_done' ? 'research_done' : 'plan_created';
  const metadata = { choice, ...(input.extraMetadata ?? {}) };
  const stored = storedOf(meta);
  if (answer) {
    const question = await readWorkflowFile(taskId, 'question');
    if (question != null) {
      await writeWorkflowFile(taskId, 'question', `${question}\n\n## 回答\n${answer}`).catch(
        (err: unknown) => log.warn({ err, taskId }, '[task-fit] could not keep the answer'),
      );
    }
  }

  if (choice === 'keep') {
    const left = await leavePause(taskId, previousStatus, metadata, true);
    if (left) await resumeTodo(taskId);
    return left;
  }
  if (choice === 'revise') {
    const status = await revise(taskId, previousStatus, answer, metadata);
    if (status) await resumeTodo(taskId);
    return status;
  }

  const parts = toSplitParts(Array.isArray(stored.parts) ? stored.parts : []);
  if (previousStatus === 'research_done') {
    if (!(await leavePause(taskId, 'research_done', metadata))) return null;
    const done = await runTaskFitSplit(taskId, parts, { actor: 'user:task-fit' });
    if (!done.ok && !done.skipped) await noteSplitFailure(taskId, done);
    await resumeTodo(taskId);
    return 'research_done';
  }
  // The plan is withdrawn before anything is filed, so it is never approved whole.
  const plan = await readWorkflowFile(taskId, 'plan');
  const out = await splitAfterPlan({
    taskId,
    planContent: plan ?? '',
    language: 'ja',
    from: 'awaiting_question',
    actor: 'user:task-fit',
    redispatch: false,
    auto: {
      decision: {
        action: 'split',
        reasons: stored.reasons ?? [],
        metrics: stored.metrics as TaskFitMetrics,
        groups: [],
      },
      parts,
      droppedDependencies: [],
    },
    extra: {
      basis: FILE_SPLIT_BASIS,
      purposeUnreadable: stored.purposeUnreadable,
      progress: stored.progress,
      chosenBy: 'person',
    },
  });
  if (!out.rolledBack) return null;
  await resumeTodo(taskId);
  await prisma.workflowTransition.create({
    data: resolvedRow(taskId, 'research_done', metadata),
  });
  return 'research_done';
}
