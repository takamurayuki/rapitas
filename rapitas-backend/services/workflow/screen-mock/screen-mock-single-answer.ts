/**
 * screen-mock-single-answer
 *
 * Applies the answers that involve a single re-drawn mock (#1965): starting a
 * re-draw from a picked mock with comments (A2), and the three answers of the
 * check question (proceed A3, send comments A4, back to three A5) plus the retry
 * of a failed re-draw (A7). Not responsible for checking the answer's shape
 * (screen-mock-answer.ts) or for drawing the mock (screen-mock-single.ts).
 */
import { prisma } from '../../../config';
import { ValidationError } from '../../../middleware/error-handler';
import { readWorkflowFile, writeWorkflowFile } from '../workflow-file-utils';
import { notifyIntakeQuestionPending } from '../../communication/notification-service';
import type { MockComment } from './screen-mock-comments';
import {
  SCREEN_MOCK_CAUSES,
  MOCK_COUNT,
  SCREEN_MOCK_KEYS,
  buildScreenMockQuestion,
  screenMockQuestionId,
  type ScreenMock,
  type ScreenMockMeta,
} from './screen-mock-question';
import type { MockTask } from './screen-mock-settle';
import { askSingleMock } from './screen-mock-single';
import {
  isCurrentRound,
  readThreeMockRound,
  recordRound,
  withRoundLock,
  writeTransitionStrict,
} from './screen-mock-store';

/** The inputs the single-mock answers read. */
export interface SingleAnswerInput {
  taskId: number;
  pauseId?: number;
  meta: ScreenMockMeta;
  comments: MockComment[];
}

/** Keys the one-mock states offer: three answers when ready, only a retry otherwise. */
export const singleAllowedKeys = (meta: ScreenMockMeta): string[] =>
  meta.state === 'ready'
    ? [SCREEN_MOCK_KEYS.proceed, SCREEN_MOCK_KEYS.sendComments, SCREEN_MOCK_KEYS.backToThree]
    : [SCREEN_MOCK_KEYS.regenerate];

/**
 * Read the task the mock flow needs.
 *
 * @param taskId - Task / タスク
 * @returns The task / タスク
 * @throws {ValidationError} The task does not exist / タスクが無い
 */
export async function loadMockTask(taskId: number): Promise<MockTask> {
  const task = (await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      title: true,
      description: true,
      acceptanceCriteria: true,
      constraints: true,
    },
  })) as MockTask | null;
  if (!task) throw new ValidationError('タスクが見つかりません。');
  return task;
}

/**
 * A2: re-draw only the picked mock, from its html and the comments left on it.
 *
 * @param input - The answer's task, the three-mock row and the comments / 回答の入力
 * @param mock - The picked mock / 選ばれた案
 */
export async function startSingleFromThree(
  input: SingleAnswerInput,
  mock: ScreenMock,
): Promise<void> {
  const { taskId, meta, comments } = input;
  await askSingleMock(await loadMockTask(taskId), {
    fromRound: meta.round,
    baseRound: meta.round,
    sourceKey: mock.id,
    baseHtml: mock.html,
    comments,
    history: comments,
    usageContext: meta.usageContext,
    researchMd: (await readWorkflowFile(taskId, 'research')) ?? '',
  });
}

async function proceed(input: SingleAnswerInput): Promise<'resume'> {
  const { taskId, meta } = input;
  const mock = meta.mocks[0];
  if (!mock) throw new ValidationError('確定する1枚がありません。');
  // NOTE: Strict like the plain choice: a choice that is not saved must not resume the task.
  await writeTransitionStrict({
    taskId,
    fromStatus: 'awaiting_question',
    toStatus: 'research_done',
    actor: 'user',
    cause: SCREEN_MOCK_CAUSES.chosen,
    metadata: {
      round: meta.round,
      mockId: meta.sourceKey ?? mock.id,
      summary: mock.summary,
      html: mock.html,
      variant: 'single',
      comments: meta.comments ?? [],
      ...(input.pauseId ? { questionTransitionId: input.pauseId } : {}),
    },
  });
  return 'resume';
}

async function sendComments(input: SingleAnswerInput): Promise<'asked'> {
  const { taskId, meta, comments } = input;
  const mock = meta.mocks[0];
  if (!mock || meta.baseRound === undefined) throw new ValidationError('作り直す1枚がありません。');
  await askSingleMock(await loadMockTask(taskId), {
    fromRound: meta.round,
    baseRound: meta.baseRound,
    sourceKey: meta.sourceKey ?? mock.id,
    baseHtml: mock.html,
    comments,
    history: [...(meta.comments ?? []), ...comments],
    usageContext: meta.usageContext,
    researchMd: (await readWorkflowFile(taskId, 'research')) ?? '',
  });
  return 'asked';
}

async function backToThree(input: SingleAnswerInput): Promise<'asked'> {
  const { taskId, meta } = input;
  const base =
    meta.baseRound === undefined ? null : await readThreeMockRound(taskId, meta.baseRound);
  // NOTE: Fail closed: with no ready three-mock row to return to, nothing is written.
  if (!base || base.mocks.length !== MOCK_COUNT)
    throw new ValidationError('戻る先の3案が見つかりません。');
  const title = (await loadMockTask(taskId)).title;
  const round = meta.round + 1;
  await withRoundLock(taskId, async () => {
    if (!(await isCurrentRound(taskId, meta.round))) {
      throw new ValidationError('この質問は新しい回に置き換わりました。');
    }
    const ready: ScreenMockMeta = {
      round,
      state: 'ready',
      questionId: screenMockQuestionId(round),
      mocks: base.mocks,
      rejections: base.rejections,
      ...(base.usageContext ? { usageContext: base.usageContext } : {}),
    };
    await recordRound(taskId, 'awaiting_question', ready);
    await writeWorkflowFile(taskId, 'question', buildScreenMockQuestion(ready, title));
  });
  await notifyIntakeQuestionPending({ taskId, taskTitle: title }).catch(() => {});
  return 'asked';
}

async function retry(input: SingleAnswerInput): Promise<'asked'> {
  const { taskId, meta } = input;
  if (!meta.retry || meta.baseRound === undefined) {
    throw new ValidationError('やり直す入力が残っていません。');
  }
  await askSingleMock(await loadMockTask(taskId), {
    fromRound: meta.round,
    baseRound: meta.baseRound,
    sourceKey: meta.sourceKey ?? 'mock-1',
    baseHtml: meta.retry.baseHtml,
    comments: meta.retry.comments,
    history: meta.comments ?? [],
    usageContext: meta.usageContext,
    researchMd: (await readWorkflowFile(taskId, 'research')) ?? '',
  });
  return 'asked';
}

/**
 * Apply an answer to a single-mock row (A3, A4, A5, A7).
 *
 * @param key - The checked key / 検査済みの key
 * @param input - The answer's task, the row and the comments / 回答の入力
 * @returns 'resume' when the mock was settled, 'asked' when the next question was raised / 次の動き
 */
export function applySingleAnswer(
  key: string,
  input: SingleAnswerInput,
): Promise<'resume' | 'asked'> {
  if (key === SCREEN_MOCK_KEYS.proceed) return proceed(input);
  if (key === SCREEN_MOCK_KEYS.sendComments) return sendComments(input);
  if (key === SCREEN_MOCK_KEYS.backToThree) return backToThree(input);
  return retry(input);
}
