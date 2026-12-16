/**
 * verify-rounds-question
 *
 * Builds, saves and parks the task on the question asked at the fourth bounce after a plan
 * approval (task 1953): keep bouncing, or stop. Not responsible for counting the bounces
 * (verify-rounds-count.ts) or for the answer (verify-rounds-answer.ts).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { withTaskLifecycleLock } from './task-lifecycle-lock';
import {
  VERIFY_ROUNDS_ASK_AFTER,
  VERIFY_ROUNDS_QUESTION_CAUSE,
  VERIFY_ROUNDS_QUESTION_ID,
  countRoundsSinceApproval,
} from './verify-rounds-count';

const log = createLogger('workflow:verify-rounds-question');

/** Longest reason shown per row; the full text stays in the bounce record. */
const MAX_REASON_CHARS = 400;

/** What the question needs to be asked and, later, to resume the held bounce. */
export interface VerifyRoundsAsk {
  taskId: number;
  /** `workflowStatus` and `updatedAt` the bounce was evaluated against. / 評価時の状態 */
  workflowStatus: string | null;
  updatedAt: Date;
  /** Reasons of the earlier bounces, then the one being held. / 過去の理由と今回の理由 */
  reasons: string[];
  /** The rejected verify.md the held bounce carries. / 保留中の verify.md */
  verifyContent: string;
  /** The status the verdict was reached from (as passed to attemptVerifyRepair). / 呼び出し時の状態 */
  currentStatus: string | null;
  grounds?: { findings?: unknown[]; route?: string; missGate?: string };
}

/** `moved`: the task changed meanwhile; nothing is parked and the earlier question is put back. */
export type VerifyRoundsAskResult = 'asked' | 'moved';

function cell(reason: string): string {
  const text = reason.replace(/\s+/g, ' ').trim();
  if (!text) return '（理由なし）';
  const cut = text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS)}…` : text;
  // A pipe would split the table row.
  // Backslashes first: otherwise a reason ending in one would swallow the escape added for a pipe.
  return cut.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/**
 * Render question.md: a table with one row per round, then the options block.
 *
 * @param reasons - Reason of each round, oldest first / 各回の理由
 * @returns Markdown / 質問本文
 */
export function renderVerifyRoundsQuestion(reasons: readonly string[]): string {
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: VERIFY_ROUNDS_QUESTION_ID,
        summary: `検証の差し戻しが${reasons.length}回目です。続けますか`,
        options: [
          {
            key: 'continue',
            label: '続ける',
            consequence: '実装役へ戻す。この後は今の上限まで止めない',
            planImpact: 'none',
          },
          {
            key: 'stop',
            label: '止める',
            consequence: 'タスクを blocked にし、理由 verify_many_rounds を残す',
            planImpact: 'none',
          },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'continue',
        recommendedReason:
          '節目を記録に残すための質問で、止める判断は人が差し戻しの内容を見たうえで行うため、無応答なら続けます。',
      },
    ],
  };
  return [
    '# 検証の差し戻しが続いています',
    '',
    `計画の承認の後、検証の差し戻しが${reasons.length}回目になりました。実装役へ戻す前に、続けるか止めるかを確認します。`,
    '',
    '## 各回の差し戻し理由',
    '',
    '| 回 | 理由 |',
    '| --- | --- |',
    ...reasons.map((r, i) => `| ${i + 1}回目 | ${cell(r)} |`),
    '',
    '```json:options',
    JSON.stringify(options, null, 2),
    '```',
  ].join('\n');
}

/**
 * Save the question, then park the task in `awaiting_question` with the held bounce recorded.
 * The file is written first: a pause without a question could not be answered.
 *
 * @param ask - Everything the question and its answer need / 質問の材料
 * @returns `asked`, or `moved` when the task changed since it was read / 結果
 * @throws Whatever the file or database write throws / 保存失敗
 */
export async function raiseVerifyRoundsQuestion(
  ask: VerifyRoundsAsk,
): Promise<VerifyRoundsAskResult> {
  const { taskId } = ask;
  // NOTE: Read, write, park and restore all happen under ONE lifecycle lock. Two verdicts at once
  // used to interleave: the loser read the old question, the winner parked, and the loser then
  // "restored" the old text over the winner's. Serialised, the loser restores the winner's text.
  // Dynamic import: tests that stub the task resolver must not load the file utilities with it.
  const { readWorkflowFile, writeWorkflowFile } = await import('./workflow-file-utils');
  const parked = await withTaskLifecycleLock(taskId, async () => {
    const earlier = await readWorkflowFile(taskId, 'question').catch(() => null);
    await writeWorkflowFile(taskId, 'question', renderVerifyRoundsQuestion(ask.reasons));
    const restore = async () => {
      if (earlier === null) return;
      await writeWorkflowFile(taskId, 'question', earlier).catch((err: unknown) =>
        log.warn({ err, taskId }, '[verify-rounds] could not restore the earlier question'),
      );
    };
    try {
      const done = await prisma.$transaction(async (tx) => {
        const moved = await tx.task.updateMany({
          where: { id: taskId, workflowStatus: ask.workflowStatus, updatedAt: ask.updatedAt },
          data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
        });
        if (moved.count !== 1) return false;
        await tx.workflowTransition.create({
          data: {
            taskId,
            fromStatus: ask.workflowStatus,
            toStatus: 'awaiting_question',
            actor: 'system',
            cause: VERIFY_ROUNDS_QUESTION_CAUSE,
            phase: 'verify',
            metadata: JSON.stringify({
              kind: 'execution_continuation',
              previousStatus: ask.workflowStatus,
              rounds: ask.reasons.length,
              heldRepair: {
                currentStatus: ask.currentStatus,
                reason: ask.reasons[ask.reasons.length - 1] ?? '',
                verifyContent: ask.verifyContent,
                findings: ask.grounds?.findings,
                route: ask.grounds?.route,
                missGate: ask.grounds?.missGate,
              },
            }),
          },
        });
        return true;
      });
      if (!done) await restore();
      return done;
    } catch (err) {
      await restore();
      throw err;
    }
  });
  if (!parked) return 'moved';
  try {
    const { notifyIntakeQuestionPending } = await import('../communication/notification-service');
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { title: true } });
    await notifyIntakeQuestionPending({ taskId, taskTitle: task?.title ?? `#${taskId}` });
  } catch (err) {
    log.warn({ err, taskId }, '[verify-rounds] question notification failed');
  }
  return 'asked';
}

/**
 * Whether the history says the next bounce must ask (shared by the bounce and by the read-only
 * pre-check, so the two cannot drift apart).
 *
 * @param history - Rounds since the last approval / 承認後の回の履歴
 * @returns True when the fourth bounce must ask / 次の差し戻しで質問するなら true
 */
export function isManyRoundsHistory(history: {
  reasons: readonly string[];
  continued: boolean;
}): boolean {
  return !history.continued && history.reasons.length >= VERIFY_ROUNDS_ASK_AFTER;
}

/**
 * Read-only: would the next bounce ask the many-rounds question? Throws on a read failure.
 *
 * @param taskId - Task id / タスクID
 * @returns True when askAtManyRounds would ask / 質問するなら true
 */
export async function wouldAskAtManyRounds(taskId: number): Promise<boolean> {
  return isManyRoundsHistory(await countRoundsSinceApproval(taskId));
}

/**
 * The entry-point step: when this would be the fourth bounce since the last plan approval and
 * nobody answered 「続ける」 yet, ask instead of bouncing. Never throws — any failure means the
 * plain bounce goes ahead, so this guard cannot stop a task by failing.
 *
 * @param ask - The bounce being evaluated, without the earlier reasons / 評価中の差し戻し
 * @param reason - Reason of the bounce being evaluated / 今回の理由
 * @returns True when the question was asked and the task is parked / 質問して止めたら true
 */
export async function askAtManyRounds(
  input: {
    taskId: number;
    /** The task row the bounce was evaluated against. / 評価時の行 */
    task: { workflowStatus: string | null; updatedAt: Date };
    currentStatus: string | null;
    verifyContent: string;
    grounds?: VerifyRoundsAsk['grounds'] & { roundsAnswered?: true };
  },
  reason: string,
): Promise<boolean> {
  if (input.grounds?.roundsAnswered) return false;
  const { task, ...rest } = input;
  const ask = { ...rest, workflowStatus: task.workflowStatus, updatedAt: task.updatedAt };
  try {
    const history = await countRoundsSinceApproval(ask.taskId);
    if (!isManyRoundsHistory(history)) return false;
    return (
      (await raiseVerifyRoundsQuestion({ ...ask, reasons: [...history.reasons, reason] })) ===
      'asked'
    );
  } catch (err) {
    log.warn({ err, taskId: ask.taskId }, '[verify-rounds] ask failed — bouncing as before');
    return false;
  }
}
