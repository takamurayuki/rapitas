/**
 * screen-mock-result-question
 *
 * The one question asked before a screen-changing task's PR is made (#1919): the
 * person compares the finished screen with the mock they chose and answers
 * 「このとおりでよい」 or 「直してほしい（理由）」. Holds the gate that asks it (or holds the
 * task when no screenshot was taken), and applies the answer. Not responsible for
 * choosing the mock (screen-mock-answer.ts) or for judging the image content.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { writeWorkflowFile } from '../workflow-file-utils';
import { createNotification } from '../../communication/notification-service';
import type { CompletionReviewReceipt } from '../requirement-replan-commit';
import { readQuestionMetadata } from '../question-kind-resolver';
import { RESULT_SCREENSHOT_PATH, SCREEN_MOCK_CAUSES } from './screen-mock-question';
import {
  buildResultViewBlock,
  hasDarkResultImage,
  type ResultViewInput,
} from './screen-mock-result-view';
import type { ResultOverride } from './screen-mock-result-override';
import { readChosenMock, withRoundLock, writeTransitionStrict } from './screen-mock-store';

const log = createLogger('screen-mock-result');

export { RESULT_SCREENSHOT_PATH };

/** Answer keys of the result question. */
export const RESULT_KEYS = { ok: 'ok', fix: 'fix' } as const;

/** The question id of a round. */
export const resultQuestionId = (round: number) => `screen-result-r${round}`;

const RESULT_CAUSES = [
  SCREEN_MOCK_CAUSES.resultQuestion,
  SCREEN_MOCK_CAUSES.resultConfirmed,
  SCREEN_MOCK_CAUSES.resultFix,
];

/** What the gate decided. `pass` lets the PR be made; the others stop before it. */
export type ResultGate = 'pass' | 'asked' | 'held';

// NOTE: Each option carries requiresOperatorAction so no timeout can adopt an answer.
const option = (key: string, label: string, consequence: string) => ({
  key,
  label,
  consequence,
  requiresOperatorAction: true,
});

/**
 * Build the question.md of one round.
 *
 * @param round - Round, 1 for the first ask / 回
 * @param title - Task title / タスクの題名
 * @param summary - One line of the chosen mock / 選ばれた案の一行
 * @param view - Mock HTML and image facts for the screen; omitted = no `json:screen-result` block / 画面用の情報
 * @returns question.md body / 質問の本文
 */
export function buildResultQuestion(
  round: number,
  title: string,
  summary: string,
  view?: ResultViewInput,
): string {
  const question = {
    id: resultQuestionId(round),
    summary: '出来上がりの画面を確かめてください',
    options: [
      option(RESULT_KEYS.ok, 'このとおりでよい', 'コミットと PR へ進む'),
      option(RESULT_KEYS.fix, '直してほしい', '理由を実装役へ返し、直したあともう一度確かめる'),
    ],
    freeTextRequired: false,
  };
  const options = JSON.stringify({ kind: 'execution_continuation', questions: [question] });
  return (
    `# 出来上がりの確認（${round} 回目）\n\n対象タスク: ${title}\n\n` +
    `選んだ案（${summary}）と、出来上がった画面（verify.md に並べてあります）を見比べてください。` +
    `「直してほしい」のときは、直す点を理由に書いてください。\n\n` +
    `\`\`\`json:options\n${options}\n\`\`\`\n` +
    (view ? buildResultViewBlock(view) : '')
  );
}

/**
 * Whether a non-empty screenshot is at the agreed path. A missing, empty or unreadable
 * file all count as "not taken": what cannot be confirmed is a failure.
 *
 * @param worktreePath - Worktree root / worktree のルート
 * @returns True only when a file with at least one byte is there / 1バイト以上なら true
 */
export async function hasResultScreenshot(
  worktreePath: string | null | undefined,
): Promise<boolean> {
  if (!worktreePath) return false;
  try {
    const info = await stat(path.join(worktreePath, ...RESULT_SCREENSHOT_PATH.split('/')));
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

export async function worktreeOf(taskId: number): Promise<string | null> {
  const session = await prisma.agentSession
    .findFirst({
      where: { config: { taskId }, worktreePath: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { worktreePath: true },
    })
    .catch(() => null);
  return session?.worktreePath ?? null;
}

/** The newest row among the given causes. */
export async function latestRowOf(taskId: number, causes: string[]) {
  return prisma.workflowTransition.findFirst({
    where: { taskId, cause: { in: causes } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, cause: true },
  });
}

export async function latestResultRow(taskId: number) {
  return prisma.workflowTransition.findFirst({
    where: { taskId, cause: { in: RESULT_CAUSES } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, cause: true, metadata: true },
  });
}

async function hold(taskId: number, title: string, status: string) {
  await writeTransitionStrict({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: SCREEN_MOCK_CAUSES.resultCaptureMissing,
    metadata: { screenshotPath: RESULT_SCREENSHOT_PATH },
  });
  await createNotification({
    type: 'system',
    title: '画面を撮れなかったため、完了を止めています',
    message: `タスク #${taskId}「${title}」は画面を変えますが、${RESULT_SCREENSHOT_PATH} に画像がありません。撮り直すまで PR を作りません。`,
    link: `/?panel=${taskId}`,
    metadata: { taskId, reason: 'screen_result_capture_missing' },
  }).catch((err) => log.warn({ err, taskId }, '[screen-result] notification failed'));
}

/**
 * Decide, before the PR is made, whether the person must check the finished screen.
 *
 * @param input - Task and the pipeline inputs kept for the answer; `fromStatus` is the status the
 *   task must be at for the question to be raised (default `verify_done`, the HTTP path; the CLI
 *   epilogue passes its live status) / タスクと回答後の再開に要る入力。`fromStatus` は質問を出せる元の状態
 * @returns `pass` for a task with no chosen mock or one already confirmed; `asked` when the
 *   question is open or was just raised; `held` when no screenshot was taken / 判定
 */
export async function gateScreenMockResult(input: {
  taskId: number;
  completionReceipt?: CompletionReviewReceipt;
  preferredBaseBranchForVerify?: string | null;
  fromStatus?: string;
  /** Set by a review-hold override: kept on the question so 「このとおりでよい」 can publish it. */
  override?: ResultOverride;
}): Promise<ResultGate> {
  const { taskId } = input;
  const fromStatus = input.fromStatus ?? 'verify_done';
  const mock = await readChosenMock(taskId);
  if (!mock) return 'pass';
  return withRoundLock(taskId, async () => {
    const latest = await latestResultRow(taskId);
    if (latest?.cause === SCREEN_MOCK_CAUSES.resultConfirmed) return 'pass';
    // A second verify save while the question is open must not raise another one.
    // NOTE: An open question that stored no receipt can never run the pipeline, and a record is never
    // patched after the fact. When this verify run has a receipt, that question is left as history
    // and a new unanswered round (new id, new question.md) is raised below; its old id is refused.
    const supersede =
      latest?.cause === SCREEN_MOCK_CAUSES.resultQuestion &&
      !readQuestionMetadata(latest.metadata).receipt &&
      !!input.completionReceipt;
    if (latest?.cause === SCREEN_MOCK_CAUSES.resultQuestion && !supersede) return 'asked';
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { title: true, workflowStatus: true },
    });
    const title = task?.title ?? '';
    const worktree = await worktreeOf(taskId);
    if (!(await hasResultScreenshot(worktree))) {
      await hold(taskId, title, fromStatus);
      return 'held';
    }
    const round =
      (await prisma.workflowTransition.count({
        where: { taskId, cause: SCREEN_MOCK_CAUSES.resultQuestion },
      })) + 1;
    const claimed = await prisma.task.updateMany({
      where: { id: taskId, workflowStatus: fromStatus },
      data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
    });
    // A superseded question may still have the task at awaiting_question: that is already claimed.
    if (claimed.count !== 1 && !(supersede && task?.workflowStatus === 'awaiting_question'))
      return 'held';
    try {
      // NOTE: The body is written before the row. A failed body write leaves no row, so the next
      // gate asks again; a row written first would make that retry look already asked.
      await writeWorkflowFile(
        taskId,
        'question',
        buildResultQuestion(round, title, mock.summary, {
          taskId,
          round,
          html: mock.html,
          hasDark: await hasDarkResultImage(worktree),
        }),
      );
      await writeTransitionStrict({
        taskId,
        fromStatus,
        toStatus: 'awaiting_question',
        actor: 'system',
        cause: SCREEN_MOCK_CAUSES.resultQuestion,
        // NOTE: previousStatus is where a 「直してほしい」 resumes: the implementer, not verify.
        metadata: {
          previousStatus: 'plan_approved',
          kind: 'execution_continuation',
          round,
          questionId: resultQuestionId(round),
          // NOTE: Stored with the question, not kept in memory: the answer may come after a restart,
          // and the pipeline cannot run without the review receipt that let it reach this gate.
          receipt: input.completionReceipt ?? null,
          preferredBaseBranchForVerify: input.preferredBaseBranchForVerify ?? null,
          ...(input.override ? { override: input.override } : {}),
        },
      });
    } catch (err) {
      await prisma.task.updateMany({
        where: { id: taskId, workflowStatus: 'awaiting_question' },
        data: { workflowStatus: fromStatus, updatedAt: new Date() },
      });
      throw err;
    }
    const { notifyIntakeQuestionPending } =
      await import('../../communication/notification-service');
    await notifyIntakeQuestionPending({ taskId, taskTitle: title }).catch(() => {});
    return 'asked';
  });
}

/**
 * The pipeline inputs stored with the newest result question.
 *
 * @param taskId - Task / タスク
 * @returns The review receipt (dates restored) and base branch, or null when the question did
 *   not store a receipt / 保存された受領書と基点ブランチ。受領書が無ければ null
 */
export async function readResultResumeInputs(taskId: number): Promise<{
  receipt: CompletionReviewReceipt;
  preferredBaseBranchForVerify: string | null;
} | null> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: SCREEN_MOCK_CAUSES.resultQuestion },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  const meta = readQuestionMetadata(row?.metadata);
  const raw = meta.receipt as Record<string, unknown> | null | undefined;
  const at = typeof raw?.evaluatedUpdatedAt === 'string' ? new Date(raw.evaluatedUpdatedAt) : null;
  if (!raw || !at || Number.isNaN(at.getTime())) return null;
  const base = meta.preferredBaseBranchForVerify;
  return {
    receipt: { ...raw, evaluatedUpdatedAt: at } as unknown as CompletionReviewReceipt,
    preferredBaseBranchForVerify: typeof base === 'string' ? base : null,
  };
}
