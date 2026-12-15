/**
 * ファイル件数の質問の適格条件と、専用回答を質問の版に結び付ける保存処理。
 */
import { createHash } from 'node:crypto';
import type { prisma } from '../../../../config/database';
import type { Prisma } from '../../../../generated/prisma-postgres';
import { ConflictError } from '../../../../middleware/error-handler';
import { sanitizeMarkdownContent } from '../../../../utils/common/mojibake-detector';
import { readQuestionMetadata } from '../../question-kind-resolver';
import type { ParsedQuestionBlock } from '../../question-options-parser';
import { QUESTION_AUTO_ADOPTED_CAUSE } from '../../question-timeout/question-hold-record';
import { FILE_SPLIT_CAUSES } from './file-split-causes';
import type { FileSplitAsk } from './file-split-question';
import { persistPlanRevisionInTransaction } from '../../plan-revision-persistence';

// 質問生成側の ID。分類時にファイル保存モジュールまで読み込まない。
const FILE_SPLIT_QUESTION_ID = 'file_split';

export interface FileSplitPause {
  id: number;
  cause: string;
  fromStatus: string | null;
  metadata: string;
}

export interface ObservedQuestionVersion {
  pauseTransitionId: number;
  content: string;
  updatedAt: Date;
}

/** 内部の見回りが専用ルートへ渡す、観測した更新時刻と採用の注記。 */
export interface TimeoutDedicatedAnswer {
  updatedAt: Date;
  note: string;
  timeoutMs: number;
}

export interface DedicatedAnswerWrite extends TimeoutDedicatedAnswer {
  version: ObservedQuestionVersion;
  answer: string;
  cause: string;
  recommendedReason: string;
}

// 通知と回答確定は、同じ順序で最新の停止を照合する。
type QuestionTransaction = Pick<
  typeof prisma,
  'workflowTransition' | 'workflowFile' | 'workflowFileVersion'
>;

export function isFileSplitQuestion(
  block: ParsedQuestionBlock | null,
  pause?: FileSplitPause,
): boolean {
  return (
    pause?.cause === FILE_SPLIT_CAUSES.question ||
    !!block?.questions.some((question) => question.id === FILE_SPLIT_QUESTION_ID)
  );
}

export function readTimeoutFileSplitChoice(
  block: ParsedQuestionBlock,
  pause?: FileSplitPause,
): 'keep' | 'split' | 'revise' | undefined {
  if (pause?.cause !== FILE_SPLIT_CAUSES.question || block.questions.length !== 1) return;
  const meta = readQuestionMetadata(pause.metadata);
  const fileSplit = readQuestionMetadata(meta.fileSplit);
  const previous =
    fileSplit.stage === 'plan'
      ? 'plan_created'
      : fileSplit.stage === 'research'
        ? 'research_done'
        : null;
  if (!previous || meta.previousStatus !== previous || pause.fromStatus !== previous) return;

  const [question] = block.questions;
  if (
    question.id !== FILE_SPLIT_QUESTION_ID ||
    new Set(question.options.map((option) => option.key)).size !== question.options.length
  )
    return;

  const { recommended } = question;
  if (recommended === 'keep') return recommended;
  const parts: unknown[] = Array.isArray(fileSplit.parts) ? fileSplit.parts : [];
  if (recommended === 'revise' && parts.length < 2) return recommended;
  if (
    recommended === 'split' &&
    parts.length >= 2 &&
    parts.every((part) => {
      const { title, scope } = readQuestionMetadata(part);
      return typeof title === 'string' && title.trim() && typeof scope === 'string' && scope.trim();
    })
  )
    return recommended;
}

export function readLatestTimeoutPause(tx: QuestionTransaction, taskId: number) {
  return tx.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true },
  });
}

export function observedQuestionWhere(taskId: number, version: ObservedQuestionVersion) {
  return { taskId, fileType: 'question', content: version.content, updatedAt: version.updatedAt };
}

/** 同じ質問を上書きできた場合だけ、元の本文を履歴に保存する。 */
export async function persistTimeoutFileSplitAnswer(
  tx: QuestionTransaction,
  taskId: number,
  version: ObservedQuestionVersion,
  answer: string,
  note: string,
): Promise<void> {
  const where = observedQuestionWhere(taskId, version);
  const original = await tx.workflowFile.findFirst({
    where,
    select: { taskId: true, fileType: true, content: true, sha256: true, sizeBytes: true },
  });
  if (!original) throw questionChanged();
  const { content } = sanitizeMarkdownContent(`${version.content}${note}\n\n## 回答\n${answer}`);
  const written = await tx.workflowFile.updateMany({
    where,
    data: {
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
      sizeBytes: Buffer.byteLength(content, 'utf-8'),
    },
  });
  if (written.count !== 1) throw questionChanged();
  await tx.workflowFileVersion.create({ data: original });
}

export function questionChanged(): ConflictError {
  return new ConflictError('この質問は既に別の質問に置き換わっています', 'question_outdated');
}

/** タスク行を確保してから、観測した停止と質問を専用回答の保存に結び付ける。 */
export async function pinDedicatedAnswer(
  tx: Prisma.TransactionClient,
  taskId: number,
  write: DedicatedAnswerWrite,
) {
  const locked = await tx.task.updateMany({
    where: { id: taskId, workflowStatus: 'awaiting_question' },
    data: { workflowStatus: 'awaiting_question' },
  });
  if (
    locked.count !== 1 ||
    (await readLatestTimeoutPause(tx, taskId))?.id !== write.version.pauseTransitionId
  ) {
    throw questionChanged();
  }
  const { MAX_AUTO_ADOPTIONS_PER_TASK } =
    await import('../../question-timeout/question-timeout-classify');
  const { readPassRecords } = await import('../../question-timeout/question-timeout-pass-records');
  const records = await readPassRecords(taskId, write.version.pauseTransitionId, tx);
  if (records.adoptedForPause || records.adoptedCount >= MAX_AUTO_ADOPTIONS_PER_TASK) {
    throw new ConflictError('質問の自動採用の上限に達しました', 'question_auto_adopt_cap');
  }
  await persistTimeoutFileSplitAnswer(tx, taskId, write.version, write.answer, write.note);
}

/** 専用回答の効果と同じトランザクションに採用履歴を記録する。 */
export async function recordDedicatedAdoption(
  tx: QuestionTransaction,
  taskId: number,
  toStatus: string,
  write: DedicatedAnswerWrite,
  questionId: string,
  key: string,
) {
  await tx.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'awaiting_question',
      toStatus,
      actor: 'system',
      cause: QUESTION_AUTO_ADOPTED_CAUSE,
      metadata: JSON.stringify({
        pauseTransitionId: write.version.pauseTransitionId,
        recommended: [{ questionId, key }],
        recommendedReasons: [{ questionId, reason: write.recommendedReason }],
        timeoutMs: write.timeoutMs,
        cause: write.cause,
      }),
    },
  });
}

export const revisionInstruction = (answer?: string) =>
  `大きさの確認への回答により、範囲と分け方の見直しが要求されました。回答本文: ${answer?.trim() || 'なし'}`;

/** 時間切れの選択がもたらす状態変更と分割を、回答の確定に含める。 */
export async function applyTimeoutFileSplitEffects(
  tx: Prisma.TransactionClient,
  input: {
    taskId: number;
    choice: 'keep' | 'split' | 'revise';
    toStatus: 'research_done' | 'plan_created';
    fromPlan: boolean;
    plan: { content: string; updatedAt: Date } | null;
    stored: Partial<FileSplitAsk>;
    answer: string;
  },
) {
  const { taskId, choice, toStatus, fromPlan, plan, stored, answer } = input;
  if (plan) {
    const { withdrawPlanForTimeoutSplit } = await import('./plan-rollback');
    await withdrawPlanForTimeoutSplit(tx, taskId, plan, stored.reasons ?? []);
  }
  const task = await tx.task.findUniqueOrThrow({
    where: { id: taskId },
    select: { status: true, updatedAt: true, description: true },
  });
  const instruction = revisionInstruction(answer);
  const { withDecisions } = await import('../task-fit-apply');
  if (choice === 'revise' && fromPlan) {
    await persistPlanRevisionInTransaction(tx, {
      taskId,
      expectedUpdatedAt: task.updatedAt,
      expectedWorkflowStatus: 'awaiting_question',
      instruction,
      actor: 'system',
      source: 'システム（自動採用）',
      extraMetadata: { routing: 'revision', routingReason: 'file_split_revise' },
    });
  } else {
    const description =
      choice === 'revise'
        ? withDecisions(task.description ?? '', [{ summary: '大きさの確認', text: instruction }])
        : undefined;
    await tx.task.update({
      where: { id: taskId },
      data: {
        workflowStatus: toStatus,
        ...(task.status === 'todo' && { status: 'in-progress' }),
        description,
      },
    });
  }
  if (choice !== 'split') return null;
  const { writeSplitInTransaction } = await import('../auto-split/task-fit-split-writes');
  const { toSplitParts } = await import('../auto-split/task-fit-split-parts');
  return writeSplitInTransaction(tx, taskId, toSplitParts(stored.parts ?? []), {
    stage: fromPlan ? 'plan' : 'research',
    actor: 'system:task-fit',
  });
}
