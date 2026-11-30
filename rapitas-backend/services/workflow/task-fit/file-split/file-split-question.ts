/**
 * file-split-question
 *
 * Asks a person about a split by file count (#1632) — the work is already under
 * way, or the files cannot be divided — and parks the task. Not responsible for
 * judging (file-split-settle.ts) or for the answer (file-split-answer.ts).
 */
import { prisma } from '../../../../config';
import { createLogger } from '../../../../config/logger';
import { withTaskLifecycleLock } from '../../task-lifecycle-lock';
import { readWorkflowFile, writeWorkflowFile } from '../../workflow-file-utils';
import type { TaskFitMetrics } from '../auto-split/task-fit-measure';
import type { SplitPart } from '../auto-split/task-fit-split-parts';
import { FILE_SPLIT_BASIS, FILE_SPLIT_CAUSES, TASK_FIT_PLAN_CAUSES } from './file-split-causes';
import type { ImplementationProgress } from './implementation-progress';

const log = createLogger('task-fit-file-split-question');

/** Id of the question in the options block. */
export const FILE_SPLIT_QUESTION_ID = 'file_split';

/** Where the task was when it was asked. */
export type FileSplitStage = 'plan' | 'research';

/** Everything the question and its answer need. */
export interface FileSplitAsk {
  taskId: number;
  stage: FileSplitStage;
  parts: SplitPart[];
  reasons: string[];
  /** Null when the file list could not be read: the size is unknown. */
  metrics: TaskFitMetrics | null;
  purposeUnreadable: string;
  progress: ImplementationProgress;
  /** Settings and list source the judgement used (research stage). */
  extra?: Record<string, unknown>;
}

/** `moved`: the task had moved on; `budget`: the question budget ran out meanwhile. */
export type RaiseResult = 'asked' | 'moved' | 'budget';

/** Answering another question: resolve it and ask this one in its place. */
export interface QuestionSwitch {
  resolvedMetadata: Record<string, unknown>;
}

const PROGRESS_TEXT: Record<ImplementationProgress, string> = {
  none: '作業用の場所に実装の変更はありません。',
  present: '作業用の場所にコミットかコミット前の変更があるため、自動では分けません。',
  unknown: '作業用の場所の変更の有無を確認できないため、自動では分けません。',
};

function render(ask: FileSplitAsk): string {
  const { parts, metrics, progress } = ask;
  const splittable = parts.length >= 2;
  const keep = {
    key: 'keep',
    label: '分けずに進める',
    consequence: '何も変えずに今の内容で進む。同じ理由で再び聞かない',
    planImpact: 'none',
  };
  const other = splittable
    ? {
        key: 'split',
        label: `${parts.length}つに分ける`,
        consequence:
          '2部目以降を後続タスクとして起票し、このタスクは1部目を担当する。計画は退避して作り直す',
        planImpact: 'approach',
      }
    : {
        key: 'revise',
        label: '範囲を見直す',
        consequence: '回答文を指示にして、範囲や分け方を見直す',
        planImpact: 'approach',
      };
  const recommended = !splittable && progress === 'none' ? 'revise' : 'keep';
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: FILE_SPLIT_QUESTION_ID,
        summary: '大きいタスクを分けるか',
        options: [other, keep],
        freeTextRequired: false,
        freeTextReason: null,
        recommended,
        recommendedReason: !metrics
          ? '宣言ファイルの一覧が読めず、大きさを確かめられないためです。'
          : recommended === 'revise'
            ? `実装の変更が無く、${metrics.fileCount} ファイルが目安を超えているためです。`
            : '実装中の作業を分けると、書いた変更が分割先とずれるおそれがあるためです。',
      },
    ],
  };
  return [
    '# 仕様確認: 大きさの確認',
    '',
    metrics
      ? `目的の申告が読めないため、ファイルの数とまとまりで判定しました。変更予定は ${metrics.fileCount} ファイル、サブシステムは ${metrics.subsystemCount} 件です。`
      : '目的の申告も変更予定のファイルの一覧も読めないため、大きさを確かめられません。',
    splittable
      ? PROGRESS_TEXT[progress]
      : metrics
        ? 'まとまりが1つ以下のため、自動では分けられません。'
        : '件数が分からないまま実装へ進めないため、確認します。',
    '',
    ...(splittable
      ? parts.flatMap((p, i) => [`### ${i + 1}部目: ${p.title}`, `範囲: ${p.scope}`, ''])
      : []),
    '```json:options',
    JSON.stringify(options, null, 2),
    '```',
  ].join('\n');
}

/**
 * Save the question and park the task, recording the judgement in the same
 * transaction. Takes the task lifecycle lock (not re-entrant).
 *
 * @param ask - What to ask about / 質問の材料
 * @returns asked, moved, or budget when the budget ran out meanwhile / 結果
 * @throws Whatever the question file or database write throws / 保存失敗
 */
export async function raiseFileSplitQuestion(ask: FileSplitAsk): Promise<RaiseResult> {
  return settled(ask.taskId, await withTaskLifecycleLock(ask.taskId, () => parkLocked(ask)));
}

/**
 * The same, for a caller that already holds the lifecycle lock — the answer
 * dispatch. With `switchFrom` the task is answering another question: that
 * one is resolved and this one is asked in its place, in one transaction.
 *
 * @param ask - What to ask about / 質問の材料
 * @param switchFrom - The question being answered, if any / 回答中の質問
 * @returns asked, moved, or budget when the budget ran out meanwhile / 結果
 * @throws Whatever the question file or database write throws / 保存失敗
 */
export async function raiseFileSplitQuestionLocked(
  ask: FileSplitAsk,
  switchFrom?: QuestionSwitch,
): Promise<RaiseResult> {
  return settled(ask.taskId, await parkLocked(ask, switchFrom));
}

async function settled(taskId: number, raised: { title: string } | Exclude<RaiseResult, 'asked'>) {
  if (typeof raised === 'string') return raised;
  await notify(taskId, raised.title);
  return 'asked' as const;
}

async function parkLocked(
  ask: FileSplitAsk,
  switchFrom?: QuestionSwitch,
): Promise<{ title: string } | Exclude<RaiseResult, 'asked'>> {
  const { taskId, stage } = ask;
  const expected = switchFrom
    ? 'awaiting_question'
    : stage === 'plan'
      ? 'plan_created'
      : 'research_done';
  // Kept to be put back if the pause is not committed: the screen must never
  // show options the pending pause would not accept.
  const earlier = await readWorkflowFile(taskId, 'question').catch(() => null);
  const current = await prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, updatedAt: true, title: true },
  });
  if (current?.workflowStatus !== expected) return 'moved';
  // NOTE: Checked again under the lock: another question may have been saved
  // since the judgement read the budget.
  const { checkPlanQuestionBudget } = await import('../../workflow-plan-question-guard');
  if (!(await checkPlanQuestionBudget(taskId)).allowed) return 'budget';
  // Written before the status moves: a pause without a question could not be answered.
  await writeWorkflowFile(taskId, 'question', render(ask));
  const restore = async () => {
    if (earlier === null) return;
    await writeWorkflowFile(taskId, 'question', earlier).catch((err: unknown) =>
      log.warn({ err, taskId }, '[task-fit] could not restore the earlier question'),
    );
  };
  let committed: { title: string } | null;
  try {
    committed = await commitPause(ask, expected, current.updatedAt, current.title, switchFrom);
  } catch (err) {
    await restore();
    throw err;
  }
  if (!committed) await restore();
  return committed ?? 'moved';
}

function commitPause(
  ask: FileSplitAsk,
  expected: string,
  updatedAt: Date,
  title: string,
  switchFrom?: QuestionSwitch,
) {
  const { taskId, stage, parts, reasons, metrics, purposeUnreadable, progress } = ask;
  const previousStatus = stage === 'plan' ? 'plan_created' : 'research_done';
  const basis = { basis: FILE_SPLIT_BASIS, purposeUnreadable, progress, ...(ask.extra ?? {}) };
  return prisma.$transaction(async (tx) => {
    const moved = await tx.task.updateMany({
      where: { id: taskId, workflowStatus: expected, updatedAt },
      data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
    });
    if (moved.count !== 1) return null;
    const row = (cause: string, from: string, to: string, metadata: Record<string, unknown>) =>
      tx.workflowTransition.create({
        data: {
          taskId,
          fromStatus: from,
          toStatus: to,
          actor: switchFrom && cause === 'question_resolved' ? 'user' : 'system',
          cause,
          phase: stage,
          metadata: JSON.stringify(metadata),
        },
      });
    if (switchFrom) {
      // The earlier question is answered; this one takes its place, so no
      // role is dispatched between the two.
      await row('question_resolved', 'awaiting_question', previousStatus, {
        ...switchFrom.resolvedMetadata,
        followedBy: FILE_SPLIT_CAUSES.question,
      });
    }
    await row(FILE_SPLIT_CAUSES.question, previousStatus, 'awaiting_question', {
      previousStatus,
      kind: 'execution_continuation',
      fileSplit: { stage, parts, reasons, metrics, ...basis },
    });
    if (stage === 'plan') {
      // One judgement per task: this is also what keeps it from asking again.
      const judged = { stage, result: 'asked', reasons, metrics, ...basis };
      await row(TASK_FIT_PLAN_CAUSES.judged, previousStatus, previousStatus, judged);
    }
    await tx.workflowQueueItem.updateMany({
      where: { taskId, status: 'waiting_approval' },
      data: { status: 'queued' },
    });
    return { title };
  });
}

async function notify(taskId: number, taskTitle: string) {
  try {
    const { notifyIntakeQuestionPending } =
      await import('../../../communication/notification-service');
    await notifyIntakeQuestionPending({ taskId, taskTitle });
  } catch (err) {
    log.warn({ err, taskId }, '[task-fit] question notification failed');
  }
}
