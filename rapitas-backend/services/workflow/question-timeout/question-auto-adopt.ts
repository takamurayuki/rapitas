/**
 * Question Auto-Adopt
 *
 * Adopts the recommended options of a timed-out question through the same
 * answer path a human answer takes (applyQuestionAnswerByKind), with the
 * recommendation's reason in the answer, and records `question_auto_adopted`
 * so later analysis can count bounces after an automatic adoption (task 1654).
 * Not responsible for deciding whether the question may be adopted.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { composeAutoAnswerText, type ParsedQuestionBlock } from '../question-options-parser';
import { createHash } from 'crypto';
import { notifyQuestionAutoAnswered } from '../../communication/notification-service';
import { QUESTION_AUTO_ADOPTED_CAUSE, QUESTION_TIMEOUT_STATUS } from './question-hold-record';
import type { TimeoutFileSplitKeep } from '../task-fit/file-split/file-split-timeout-keep';

const log = createLogger('workflow-reconciler');

/** Heading of the note appended to question.md before the answer is applied. */
export const AUTO_ADOPT_NOTE_HEADING = '## 自動採用（無応答タイムアウト）';

/** The part of applyQuestionAnswerByKind's input this module sends. */
export interface AdoptAnswerParams {
  taskId: number;
  answer: string;
  actor: 'system';
  sourceLabel: string;
  selections: { questionId: string; selectedKey: string }[];
  extraMetadata: Record<string, unknown>;
  /** The question read; refused with 409 inside the answer lock when it changed. / 読んだ質問の版 */
  expectedQuestion: { pauseTransitionId: number; content: string };
  timeoutFileSplitKeep?: TimeoutFileSplitKeep;
}

/**
 * The routes-layer functions the adoption calls, injected by the reconciler
 * (services/ must not import routes/, not even for a type).
 */
export interface AdoptAnswerDeps {
  /** The answer path a human answer takes (applyQuestionAnswerByKind). / 人の回答と同じ回答処理 */
  applyAnswer(params: AdoptAnswerParams): Promise<{ toStatus: string; kind: string }>;
  /** Re-dispatch the planner after a plan-revision answer (task 1310). / 計画担当の再起動 */
  redispatchAfterAnswer: (taskId: number) => Promise<unknown>;
}

/** Input of {@link adoptRecommendedAnswer}. */
export interface AdoptRecommendedInput {
  task: { id: number; title: string };
  /** The `awaiting_question` transition being answered. / 停止記録 */
  pause: { id: number; cause: string };
  questionContent: string;
  /** question.md updatedAt as read; the note write is conditional on it. / 読んだ更新時刻 */
  questionUpdatedAt: Date;
  block: ParsedQuestionBlock;
  timeoutMs: number;
  elapsedMinutes: number;
  fileSplitKeep?: true;
}

/**
 * The answer body: the composed selection text, then the wait and each
 * question's recommendedReason, so the record shows why it was chosen.
 *
 * @param block - Parsed question block / 質問ブロック
 * @param minutes - Configured wait in minutes / 待った時間（分）
 * @returns Answer text and selections / 回答文と選択
 */
export function composeAdoptedAnswer(block: ParsedQuestionBlock, minutes: number) {
  const { answerText, selections } = composeAutoAnswerText(block);
  const reasons = block.questions.map((q) => `- 推奨の理由: ${q.id}: ${q.recommendedReason}`);
  const answer = `${answerText}\n\n無応答 ${minutes} 分のため推奨を自動採用。\n${reasons.join('\n')}`;
  return { answer, selections };
}

/**
 * F3 of the task 1654 bounce: re-read the latest pause and question.md, and
 * write the note only onto the question that was read (conditional on its
 * updatedAt). Returns the body the answer path must still find, or null when
 * the question changed — then nothing is written and nothing is sent.
 */
async function pinQuestionVersion(
  input: AdoptRecommendedInput,
  note: string,
): Promise<string | null> {
  const taskId = input.task.id;
  const [latestPause, file] = await Promise.all([
    prisma.workflowTransition.findFirst({
      where: { taskId, toStatus: 'awaiting_question' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    }),
    prisma.workflowFile.findFirst({
      where: { taskId, fileType: 'question' },
      select: { content: true, ...(input.fileSplitKeep ? { updatedAt: true } : {}) },
    }),
  ]);
  const changed =
    latestPause?.id !== input.pause.id
      ? 'pause_changed'
      : file?.content !== input.questionContent ||
          (input.fileSplitKeep && file.updatedAt.getTime() !== input.questionUpdatedAt.getTime())
        ? 'content_changed'
        : null;
  if (changed) {
    log.info({ taskId, reason: changed }, '[reconciler] question changed since read; not adopted');
    return null;
  }
  if (input.fileSplitKeep) return input.questionContent;
  // A retry after a failed answer must not stack a second note.
  if (input.questionContent.includes(AUTO_ADOPT_NOTE_HEADING)) return input.questionContent;
  const content = `${input.questionContent}${note}`;
  const written = await prisma.workflowFile.updateMany({
    where: { taskId, fileType: 'question', updatedAt: input.questionUpdatedAt },
    data: {
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
      sizeBytes: Buffer.byteLength(content, 'utf-8'),
    },
  });
  if (written.count !== 1) {
    log.info(
      { taskId, reason: 'content_changed' },
      '[reconciler] question changed since read; not adopted',
    );
    return null;
  }
  return content;
}

/**
 * Adopt the recommendation. Errors from the answer path (409 when a human
 * answered first or the question changed, 404, …) propagate, and then
 * nothing is recorded or notified.
 *
 * @param input - Question and its context / 質問と状況
 * @param deps - Routes-layer answer functions / 回答処理の関数
 * @returns The workflow status the answer moved the task to, or `'outdated'`
 *   when the question changed since it was read (nothing written) / 回答後の状態
 */
export async function adoptRecommendedAnswer(
  input: AdoptRecommendedInput,
  deps: AdoptAnswerDeps,
): Promise<string> {
  const { task, pause, block, timeoutMs, elapsedMinutes } = input;
  const minutes = Math.round(timeoutMs / 60_000);
  const firstQuestion = block.questions[0];
  const recommendedLabel =
    firstQuestion.options.find((o) => o.key === firstQuestion.recommended)?.label ??
    firstQuestion.recommended;

  const note =
    `\n\n${AUTO_ADOPT_NOTE_HEADING}\n` +
    `${elapsedMinutes}分間ユーザーの応答が無かったため、推奨選択肢「${recommendedLabel}」を自動採用しました。` +
    `変更する場合は基準を訂正して再実行してください。`;
  const expectedContent = await pinQuestionVersion(input, note);
  if (expectedContent === null) return 'outdated';

  const { answer, selections } = composeAdoptedAnswer(block, minutes);
  const recommended = block.questions.map((q) => ({ questionId: q.id, key: q.recommended }));
  const applied = await deps.applyAnswer({
    taskId: task.id,
    answer,
    actor: 'system',
    sourceLabel: '推奨案の自動採用（無応答タイムアウト）',
    selections,
    extraMetadata: {
      reason: 'auto_recommended',
      recommended,
      autoAnswerTimeoutMs: timeoutMs,
      pauseTransitionId: pause.id,
    },
    expectedQuestion: { pauseTransitionId: pause.id, content: expectedContent },
    ...(input.fileSplitKeep && {
      timeoutFileSplitKeep: {
        updatedAt: input.questionUpdatedAt,
        note: expectedContent.includes(AUTO_ADOPT_NOTE_HEADING) ? '' : note,
        timeoutMs,
      },
    }),
  });

  // NOTE: plan revision only persists research_done; without a re-dispatch the task stalls with
  // no agent and no queue item (task 1310).
  if (applied.kind === 'plan_revision') {
    await deps.redispatchAfterAnswer(task.id).catch((err) => {
      log.warn({ err, taskId: task.id }, '[reconciler] plan-revision re-dispatch failed');
    });
  }

  // A file-split answer can land back in awaiting_question; a row with that
  // toStatus would be read as the newest pause, so the sentinel is used instead.
  const toStatus =
    applied.toStatus === 'awaiting_question' ? QUESTION_TIMEOUT_STATUS : applied.toStatus;
  if (!input.fileSplitKeep)
    await prisma.workflowTransition
      .create({
        data: {
          taskId: task.id,
          fromStatus: 'awaiting_question',
          toStatus,
          actor: 'system',
          cause: QUESTION_AUTO_ADOPTED_CAUSE,
          metadata: JSON.stringify({
            pauseTransitionId: pause.id,
            recommended,
            recommendedReasons: block.questions.map((q) => ({
              questionId: q.id,
              reason: q.recommendedReason,
            })),
            timeoutMs,
            cause: pause.cause,
          }),
        },
      })
      .catch((err) => {
        // The answer is applied; a missing row only under-counts the cap by one.
        log.warn({ err, taskId: task.id }, '[reconciler] failed to record question_auto_adopted');
      });

  await notifyQuestionAutoAnswered(task.id, task.title, recommendedLabel, elapsedMinutes).catch(
    (err) => {
      log.warn({ err, taskId: task.id }, '[reconciler] failed to send auto-answer notification');
    },
  );
  log.info(
    { taskId: task.id, cause: pause.cause, recommendedLabel, elapsedMinutes },
    '[reconciler] healStaleQuestionAutoAnswer: auto-adopted recommended option',
  );
  return applied.toStatus;
}
