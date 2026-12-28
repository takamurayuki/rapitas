/**
 * screen-mock-settle
 *
 * Stops a task that changes a screen at awaiting_question with three mocks
 * before its plan is made (#1913): generates them, saves the question and the
 * round in a transition, and turns every failure into a question that asks the
 * person to regenerate. Not responsible for applying the answer (see
 * screen-mock-answer.ts) or for checking the mock html (screen-mock-validate.ts).
 */
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { writeWorkflowFile } from '../workflow-file-utils';
import { realtimeService } from '../../communication/realtime-service';
import { notifyIntakeQuestionPending } from '../../communication/notification-service';
import { extractTaskFit } from '../task-fit/task-fit';
import {
  buildFailureQuestion,
  buildGeneratingQuestion,
  buildScreenMockQuestion,
  screenMockQuestionId,
  type ScreenMock,
  type ScreenMockMeta,
} from './screen-mock-question';
import { generate } from './screen-mock-generate';
import { keptPartHasScreen } from './screen-mock-split-scope';
import {
  alreadyChosen,
  isCurrentRound,
  isMockPending,
  recordRound,
  withRoundLock,
} from './screen-mock-store';
import { clearMockGenerating, markMockGenerating } from './screen-mock-inflight';

const log = createLogger('screen-mock-settle');

// NOTE: Moved to screen-mock-generate.ts (#2285) for the line budget; re-exported for callers.
export { MockTimeoutError, generateOne } from './screen-mock-generate';

/** The task fields the mock flow reads. */
export interface MockTask {
  id: number;
  title: string;
  description?: string | null;
  acceptanceCriteria?: unknown;
  constraints?: unknown;
  workflowStatus?: string | null;
}

/** One round to run. */
export interface AskScreenMockInput {
  round: number;
  /** Status the transition leaves; the task itself stays at awaiting_question. */
  fromStatus: string;
  rejections: { round: number; reason: string }[];
  previous: ScreenMock[];
  /** When true the task is moved research_done -> awaiting_question first. */
  claim?: boolean;
  researchMd?: string;
}

// NOTE: Imported on use — many tests mock workflow-file-utils with only the
// writer, and a static import of the reader would stop all of them.
async function readResearch(taskId: number): Promise<string | null> {
  const { readWorkflowFile } = await import('../workflow-file-utils');
  return readWorkflowFile(taskId, 'research');
}

/**
 * Raise one round of the mock question: a generating question first, then the
 * three mocks, or a failure question when they could not be made.
 *
 * @param task - The task / タスク
 * @param input - The round, earlier rounds and rejections / 回と前回までの案・却下理由
 * @returns Always true: the task is waiting for a person / 常に true（人の待ち）
 */
export async function askScreenMock(task: MockTask, input: AskScreenMockInput): Promise<boolean> {
  // NOTE: Marked before the generating row exists, so the stranded-round recovery
  // (screen-mock-recovery.ts) never draws a round this process is still drawing.
  markMockGenerating(task.id);
  try {
    return await drawRound(task, input);
  } finally {
    clearMockGenerating(task.id);
  }
}

async function drawRound(task: MockTask, input: AskScreenMockInput): Promise<boolean> {
  const { round, fromStatus, rejections } = input;
  const base = { round, questionId: screenMockQuestionId(round), rejections };
  if (input.claim) {
    const claimed = await prisma.task.updateMany({
      where: { id: task.id, workflowStatus: 'research_done' },
      data: { workflowStatus: 'awaiting_question', updatedAt: new Date() },
    });
    // A second save found the task already claimed: the first one generates.
    if (claimed.count === 0) return isMockPending(task.id);
  }
  const generating: ScreenMockMeta = { ...base, state: 'generating', mocks: [] };
  await withRoundLock(task.id, async () => {
    await recordRound(task.id, fromStatus, generating);
    await writeWorkflowFile(task.id, 'question', buildGeneratingQuestion(round, task.title));
  });

  let outcome: Awaited<ReturnType<typeof generate>>;
  try {
    const researchMd = input.researchMd ?? (await readResearch(task.id)) ?? '';
    outcome = await generate(task, input, researchMd);
  } catch (err) {
    log.error({ err, taskId: task.id }, '[screen-mock] generation crashed');
    outcome = { failure: 'generation_failed' };
  }
  try {
    // NOTE: Check and save are one locked step. A person may have asked for a newer round
    // while this one ran; its late result is dropped so it cannot put the older question back.
    const saved = await withRoundLock(task.id, async () => {
      if (!(await isCurrentRound(task.id, round))) return false;
      // The row is saved before the question file, so a failed save leaves the earlier
      // generating question, which a person can regenerate from.
      if ('mocks' in outcome) {
        const { mocks, usageContext } = outcome;
        const ready: ScreenMockMeta = {
          ...base,
          state: 'ready',
          mocks,
          ...(usageContext ? { usageContext } : {}),
        };
        await recordRound(task.id, 'awaiting_question', ready);
        await writeWorkflowFile(task.id, 'question', buildScreenMockQuestion(ready, task.title));
      } else {
        const failed: ScreenMockMeta = {
          ...base,
          state: 'failed',
          mocks: [],
          failureReason: outcome.failure,
        };
        await recordRound(task.id, 'awaiting_question', failed);
        const body = buildFailureQuestion(round, outcome.failure, task.title);
        await writeWorkflowFile(task.id, 'question', body);
      }
      return true;
    });
    if (!saved) {
      log.warn({ taskId: task.id, round }, '[screen-mock] dropped a result of an older round');
      return true;
    }
    // NOTE: awaiting_question is polled by no viewer, so without this the open page kept the
    // generating question (only 作り直す) after the mocks were saved (task 2329).
    realtimeService.sendTaskUpdate(task.id, 'task_updated', { reason: 'screen_mock_question' });
    await notifyIntakeQuestionPending({ taskId: task.id, taskTitle: task.title }).catch(() => {});
  } catch (err) {
    // NOTE: Not rethrown — the task is already awaiting_question, which stops the plan; a
    // person can regenerate from the generating question that was written first.
    log.error({ err, taskId: task.id }, '[screen-mock] could not save the result question');
  }
  return true;
}

/**
 * Stop a task whose research says it changes a screen, before its plan.
 *
 * @param taskId - Task whose research was just saved / 調査を保存したタスク
 * @param researchMd - The saved research / 保存した調査結果
 * @returns True when the task was stopped at awaiting_question / 質問で止めた場合 true
 */
export async function settleScreenMockFromResearch(
  taskId: number,
  researchMd: string,
): Promise<boolean> {
  // The flag is read first so a task that does not change a screen touches nothing.
  if (extractTaskFit(researchMd)?.changesScreen !== true) return false;
  try {
    const task = (await prisma.task.findUnique({
      where: { id: taskId },
      select: {
        id: true,
        title: true,
        description: true,
        acceptanceCriteria: true,
        constraints: true,
        workflowStatus: true,
      },
    })) as MockTask | null;
    if (!task || task.workflowStatus !== 'research_done') return false;
    if ((await alreadyChosen(taskId)) || !(await keptPartHasScreen(taskId))) return false;
    return await askScreenMock(task, {
      round: 1,
      fromStatus: 'research_done',
      rejections: [],
      previous: [],
      claim: true,
      researchMd,
    });
  } catch (err) {
    // NOTE: Fail closed, also when the task could not be read: going on to the plan
    // would skip the person's choice, and the flag already says this task needs it.
    log.error({ err, taskId }, '[screen-mock] could not stop for the mocks');
    return true;
  }
}

/**
 * After an earlier question was answered, raise the mock question when the
 * research says the task changes a screen and none was chosen yet.
 *
 * @param taskId - Task whose question was just answered / 回答したタスク
 * @returns True when the mock question was raised / モックの質問を出した場合 true
 */
export async function raiseScreenMockAfterAnswer(taskId: number): Promise<boolean> {
  const researchMd = await readResearch(taskId);
  if (!researchMd || extractTaskFit(researchMd)?.changesScreen !== true) return false;
  if ((await alreadyChosen(taskId)) || !(await keptPartHasScreen(taskId))) return false;
  const task = (await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      title: true,
      description: true,
      acceptanceCriteria: true,
      constraints: true,
      workflowStatus: true,
    },
  })) as MockTask | null;
  if (!task) return false;
  return askScreenMock(task, {
    round: 1,
    fromStatus: 'awaiting_question',
    rejections: [],
    previous: [],
    researchMd,
  });
}
