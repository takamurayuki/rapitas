/**
 * screen-mock-result-question
 *
 * The one question asked before a screen-changing task's PR is made (#1919): the person checks
 * the finished screen and answers 「このとおりでよい」 or 「直してほしい（理由）」. With a chosen mock
 * the two are compared; without one, screen files in the diff are enough to ask (#2056), unless
 * they only remove pages (#2299). With a mock and no screen file, the code diff is shown instead
 * of a screenshot (#2311). When every screen file is Flutter, the screenshot is taken here, and
 * the diff and the reason are shown if that fails (#2346).
 * Holds the gate that asks it (or holds the task when there is no screenshot to show). Not
 * responsible for choosing the mock (screen-mock-answer.ts), the question text
 * (screen-mock-result-body.ts) or for judging the image content.
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { writeWorkflowFile } from '../workflow-file-utils';
import { createNotification } from '../../communication/notification-service';
import type { CompletionReviewReceipt } from '../requirement-replan-commit';
import { readQuestionMetadata } from '../question-kind-resolver';
import { RESULT_SCREENSHOT_PATH, SCREEN_MOCK_CAUSES } from './screen-mock-question';
import { hasDarkResultImage, isServableResultImage } from './screen-mock-result-view';
import { RESULT_KEYS, buildResultQuestion, resultQuestionId } from './screen-mock-result-body';
import { isFlutterScreenFile } from './screen-file-kinds';
import type { ResultOverride } from './screen-mock-result-override';
import { readChosenMock, withRoundLock, writeTransitionStrict } from './screen-mock-store';

const log = createLogger('screen-mock-result');

export { RESULT_SCREENSHOT_PATH, RESULT_KEYS, resultQuestionId, buildResultQuestion };

const RESULT_CAUSES = [
  SCREEN_MOCK_CAUSES.resultQuestion,
  SCREEN_MOCK_CAUSES.resultConfirmed,
  SCREEN_MOCK_CAUSES.resultFix,
];

/** What the gate decided. `pass` lets the PR be made; the others stop before it. */
export type ResultGate = 'pass' | 'asked' | 'held';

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
    message: `タスク #${taskId}「${title}」は画面を変えますが、${RESULT_SCREENSHOT_PATH} に表示できる画像（PNG、5MB 以内）がありません。撮り直すまで PR を作りません。`,
    link: `/?panel=${taskId}`,
    metadata: { taskId, reason: 'screen_result_capture_missing' },
  }).catch((err) => log.warn({ err, taskId }, '[screen-result] notification failed'));
}

/** One row per set of removed routes: a repeated gate call adds nothing. */
async function recordSkippedDeletion(taskId: number, status: string, deletedRoutes: string[]) {
  const last = await latestSkippedDeletion(taskId);
  const recorded = readQuestionMetadata(last?.metadata).deletedRoutes;
  if (JSON.stringify(recorded) === JSON.stringify(deletedRoutes)) return;
  await writeTransitionStrict({
    taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: SCREEN_MOCK_CAUSES.resultSkippedDeletion,
    metadata: { deletedRoutes },
  });
}

async function latestSkippedDeletion(taskId: number) {
  return prisma.workflowTransition.findFirst({
    where: { taskId, cause: SCREEN_MOCK_CAUSES.resultSkippedDeletion },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
}

/**
 * Decide, before the PR is made, whether the person must check the finished screen.
 *
 * @param input - Task and the pipeline inputs kept for the answer; `fromStatus` is the status the
 *   task must be at for the question to be raised (default `verify_done`, the HTTP path; the CLI
 *   epilogue passes its live status) / タスクと回答後の再開に要る入力。`fromStatus` は質問を出せる元の状態
 * @returns `pass` for a confirmed task, or one with no chosen mock whose diff has no screen file
 *   or only removes pages;
 *   `asked` when the question is open or was just raised; `held` when the question needs a
 *   screenshot and there is none the image window would serve / 判定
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
    // Without a chosen mock the diff decides whether to ask; with one it decides what is shown.
    const { checkScreenDiff } = await import('./screen-diff-check');
    const diff = await checkScreenDiff(taskId);
    if (!mock) {
      if (diff.kind === 'none') return 'pass';
      // NOTE: Not while superseding: the task may still wait at awaiting_question for that question.
      if (diff.kind === 'screen' && diff.dir && diff.base && !supersede) {
        const { checkScreenDeletion } = await import('./screen-deletion-check');
        const { dir, base, files } = diff;
        const removed = await checkScreenDeletion({ dir, base, files });
        if (removed) {
          await recordSkippedDeletion(taskId, fromStatus, removed);
          return 'pass';
        }
      }
    }
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { title: true, workflowStatus: true },
    });
    const title = task?.title ?? '';
    const worktree = await worktreeOf(taskId);
    const flutterFiles = diff.kind === 'screen' ? diff.files.filter(isFlutterScreenFile) : [];
    let captureFailure: string | undefined;
    // Only a diff of Flutter screens alone: a web screen keeps the image the verifier took.
    if (
      diff.kind === 'screen' &&
      flutterFiles.length > 0 &&
      flutterFiles.length === diff.files.length
    ) {
      if (diff.dir && diff.base) {
        const { captureFlutterScreen } = await import('./flutter-screen-capture');
        const shot = await captureFlutterScreen({ worktree, base: diff.base });
        if (!shot.ok) captureFailure = shot.reason;
      }
    }
    // Only a diff that can be read back replaces the image (no directory = nothing to show).
    const codeDiff =
      captureFailure !== undefined || (!!mock && diff.kind === 'none' && !!diff.dir && !!diff.base);
    // NOTE: The image window's own read decides, with or without a mock (#2073). Only checking that a
    // file exists let a JPEG named result.png through (task 2050): the image never loaded and the
    // screen keeps 「このとおりでよい」 disabled until it does, so the question had no answer.
    if (!codeDiff && !(await isServableResultImage(worktree, 'result'))) {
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
      const view = {
        taskId,
        round,
        html: mock?.html ?? null,
        hasDark: !codeDiff && (await hasDarkResultImage(worktree)),
        codeDiff,
      };
      await writeWorkflowFile(
        taskId,
        'question',
        buildResultQuestion(round, title, mock?.summary ?? null, view, diff, {
          captureFailure,
          mobileNotCaptured:
            diff.kind === 'screen' &&
            flutterFiles.length > 0 &&
            flutterFiles.length < diff.files.length,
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
