/**
 * screen-mock-result-answer
 *
 * Validates and applies a person's answer to the result question (#1919): 「このとおりでよい」
 * starts the commit/PR pipeline once, 「直してほしい」 keeps the reason for the implementer and
 * sends the task back to it. Not responsible for raising the question (see
 * screen-mock-result-question.ts) or for the HTTP request.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { ValidationError } from '../../../middleware/error-handler';
import type { CompletionReviewReceipt } from '../requirement-replan-commit';
import { readWorkflowFile } from '../workflow-file-utils';
import type { TransitionActor } from '../transition-recorder';
import { readQuestionMetadata } from '../question-kind-resolver';
import { SCREEN_MOCK_CAUSES } from './screen-mock-question';
import { confirmOverrideResult } from './screen-mock-result-override';
import { writeTransitionStrict } from './screen-mock-store';
import {
  RESULT_KEYS,
  RESULT_SCREENSHOT_PATH,
  latestResultRow,
  readResultResumeInputs,
  worktreeOf,
} from './screen-mock-result-question';

const log = createLogger('screen-mock-result');

/** The pipeline entry the answer starts after 「このとおりでよい」. */
export type ResumePipeline = (params: {
  taskId: number;
  savedContent: string;
  completionReceipt: CompletionReviewReceipt;
  preferredBaseBranchForVerify: string | null;
}) => Promise<unknown>;

/** Inputs of the answer functions. */
export interface ResultAnswerInput {
  actor: TransitionActor | string;
  answer?: string;
  selections: { questionId: string; selectedKey: string | null }[] | undefined;
  meta: Record<string, unknown> | null | undefined;
}

/**
 * Check an answer before anything is claimed or written.
 *
 * @param input - Actor, answer text, selections and the question's metadata / 回答の入力
 * @returns The key chosen / 選ばれた key
 * @throws {ValidationError} Not a person, not one valid key, an old round, or no reason / 検証に失敗
 */
export function assertScreenMockAnswer(input: ResultAnswerInput): string {
  if (input.actor !== 'user') throw new ValidationError('出来上がりの質問は人だけが回答できます。');
  if (input.selections?.length !== 1) throw new ValidationError('選択肢を1つだけ選んでください。');
  const { questionId, selectedKey } = input.selections[0];
  const expected = readQuestionMetadata(input.meta)?.questionId;
  if (typeof expected === 'string' && questionId !== expected)
    throw new ValidationError('この質問は新しい回に置き換わりました。');
  if (selectedKey !== RESULT_KEYS.ok && selectedKey !== RESULT_KEYS.fix)
    throw new ValidationError('選べない答えです。');
  // trim() also removes the full-width space, so a reason of spaces only is empty.
  if (selectedKey === RESULT_KEYS.fix && !(input.answer ?? '').trim())
    throw new ValidationError('「直してほしい」を選ぶときは、理由を書いてください。');
  return selectedKey;
}

/**
 * Apply a checked answer.
 *
 * @param input - The same input that passed {@link assertScreenMockAnswer} / 検証済みの回答
 * @returns `confirmed` after 「このとおりでよい」 (the task is already back at verify_done and the
 *   commit/PR pipeline is started once); `resume` after 「直してほしい」 (the caller resumes the
 *   implementer) / 次の動き
 */
export async function applyScreenMockAnswer(
  input: ResultAnswerInput & {
    pauseId?: number;
    taskId: number;
    /** Runs the commit/PR pipeline; supplied by the route layer (services may not import routes). */
    resumePipeline?: ResumePipeline;
  },
): Promise<'confirmed' | 'resume'> {
  const key = assertScreenMockAnswer(input);
  const { taskId } = input;
  const round = Number(readQuestionMetadata(input.meta)?.round) || 1;
  const base = { round, ...(input.pauseId ? { questionTransitionId: input.pauseId } : {}) };
  if (key === RESULT_KEYS.fix) {
    const reason = (input.answer ?? '').trim();
    await writeTransitionStrict({
      taskId,
      fromStatus: 'awaiting_question',
      toStatus: 'plan_approved',
      actor: 'user',
      cause: SCREEN_MOCK_CAUSES.resultFix,
      metadata: { ...base, reason },
    });
    // The old image shows the screen the person just rejected; the verifier must take a new one.
    const worktree = await worktreeOf(taskId);
    if (worktree)
      await rm(path.join(worktree, ...RESULT_SCREENSHOT_PATH.split('/')), { force: true }).catch(
        () => {},
      );
    return 'resume';
  }
  // NOTE: Everything that can fail (the lookups, the mark, the saved verify text) runs while the task
  // is still awaiting_question, and the conditional status move is the LAST database step. A failure
  // before it leaves the task answerable, so the resent answer is not refused as already answered
  // and still runs the pipeline; the move itself (count === 1) is what keeps the run to once.
  const inputs = await readResultResumeInputs(taskId);
  // An override's question stored no receipt; it publishes with the binding it stored instead.
  if (!inputs && (await confirmOverrideResult(taskId, base))) return 'confirmed';
  const run = input.resumePipeline;
  if (!inputs || !run) {
    // Refused before any change: guessing a review verdict would let an unreviewed result through.
    throw new ValidationError(
      '確認済みのレビュー結果が見つからないため続行できません。検証をやり直してから回答してください。',
    );
  }
  const savedContent = (await readWorkflowFile(taskId, 'verify')) ?? '';
  if ((await latestResultRow(taskId))?.cause !== SCREEN_MOCK_CAUSES.resultConfirmed) {
    await writeTransitionStrict({
      taskId,
      fromStatus: 'awaiting_question',
      toStatus: 'verify_done',
      actor: 'user',
      cause: SCREEN_MOCK_CAUSES.resultConfirmed,
      metadata: base,
    });
  }
  const evaluatedUpdatedAt = new Date(
    Math.max(Date.now(), inputs.receipt.evaluatedUpdatedAt.getTime() + 1),
  );
  const moved = await prisma.task.updateMany({
    where: { id: taskId, workflowStatus: 'awaiting_question' },
    data: { workflowStatus: 'verify_done', updatedAt: evaluatedUpdatedAt },
  });
  if (moved.count !== 1) return 'confirmed';
  // NOTE: Started after this answer returns — the answer runs inside the task lifecycle lock,
  // and the pipeline takes locks of its own.
  setTimeout(() => {
    void run({
      taskId,
      savedContent,
      completionReceipt: { ...inputs.receipt, evaluatedUpdatedAt },
      preferredBaseBranchForVerify: inputs.preferredBaseBranchForVerify,
    }).catch((err) => log.error({ err, taskId }, '[screen-result] commit/PR pipeline failed'));
  }, 0);
  return 'confirmed';
}
