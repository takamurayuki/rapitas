/**
 * screen-mock-answer
 *
 * Validates and applies a person's answer to the screen-mock question (#1913):
 * picking a mock records it and lets the task go on to its plan; 「どれも違う」
 * with a reason (or a regenerate) raises the next round, keeping the earlier
 * rounds in their transitions. Not responsible for the HTTP request or for the
 * resume that follows a chosen mock.
 */
import { prisma } from '../../../config';
import { ValidationError } from '../../../middleware/error-handler';
import { readWorkflowFile } from '../workflow-file-utils';
import type { TransitionActor } from '../transition-recorder';
import { writeTransitionStrict } from './screen-mock-store';
import {
  SCREEN_MOCK_CAUSES,
  SCREEN_MOCK_KEYS,
  readScreenMockMeta,
  type ScreenMockMeta,
} from './screen-mock-question';
import { askScreenMock, type MockTask } from './screen-mock-settle';

type Selections = { questionId: string; selectedKey: string | null }[] | undefined;

/** Inputs of {@link assertScreenMockAnswer}. */
export interface ScreenMockAnswerInput {
  actor: TransitionActor | string;
  answer?: string;
  selections: Selections;
  meta: Record<string, unknown> | null | undefined;
}

function chosenKey(input: ScreenMockAnswerInput, meta: ScreenMockMeta): string {
  if (input.actor !== 'user') throw new ValidationError('画面モックの質問は人だけが回答できます。');
  if (input.selections?.length !== 1) throw new ValidationError('案を1つだけ選んでください。');
  const { questionId, selectedKey } = input.selections[0];
  // A second answer to an earlier round names the old question id and stops here.
  if (questionId !== meta.questionId)
    throw new ValidationError('この質問は新しい回に置き換わりました。');
  const allowed =
    meta.state === 'ready'
      ? [...meta.mocks.map((m) => m.id), SCREEN_MOCK_KEYS.none]
      : [SCREEN_MOCK_KEYS.regenerate];
  if (!selectedKey || !allowed.includes(selectedKey)) {
    throw new ValidationError('選べない案です。');
  }
  return selectedKey;
}

/**
 * Check an answer before anything is claimed or written.
 *
 * @param input - Actor, answer text, selections and the question's metadata / 回答の入力
 * @returns The key chosen / 選ばれた key
 * @throws {ValidationError} Not a person, not one valid key, an old round, or no reason / 検証に失敗
 */
export function assertScreenMockAnswer(input: ScreenMockAnswerInput): string {
  const meta = readScreenMockMeta(input.meta);
  const key = chosenKey(input, meta);
  // trim() also removes the full-width space, so a reason of spaces only is empty.
  if (key === SCREEN_MOCK_KEYS.none && !(input.answer ?? '').trim()) {
    throw new ValidationError('「どれも違う」を選ぶときは、理由を書いてください。');
  }
  return key;
}

/**
 * Apply a checked answer.
 *
 * @param input - The same input that passed {@link assertScreenMockAnswer} / 検証済みの回答
 * @returns 'resume' when a mock was chosen, 'asked' when the next round was raised / 次の動き
 */
export async function applyScreenMockAnswer(
  input: ScreenMockAnswerInput & { pauseId?: number; taskId: number },
): Promise<'resume' | 'asked'> {
  const meta = readScreenMockMeta(input.meta);
  const key = assertScreenMockAnswer(input);
  const taskId = input.taskId;
  const mock = meta.mocks.find((m) => m.id === key);
  if (mock) {
    // NOTE: Strict on purpose: if the choice is not saved the answer fails and the
    // question stays open, instead of resuming with no chosen mock on record.
    await writeTransitionStrict({
      taskId,
      fromStatus: 'awaiting_question',
      // NOTE: research_done, not awaiting_question — the latest awaiting_question row is
      // taken as the pending pause, and this answer has settled it.
      toStatus: 'research_done',
      actor: 'user',
      cause: SCREEN_MOCK_CAUSES.chosen,
      metadata: {
        round: meta.round,
        mockId: mock.id,
        summary: mock.summary,
        html: mock.html,
        ...(input.pauseId ? { questionTransitionId: input.pauseId } : {}),
      },
    });
    return 'resume';
  }
  const reason = (input.answer ?? '').trim();
  const rejections =
    key === SCREEN_MOCK_KEYS.none
      ? [...meta.rejections, { round: meta.round, reason }]
      : meta.rejections;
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
  await askScreenMock(task, {
    round: meta.round + 1,
    fromStatus: 'awaiting_question',
    rejections,
    previous: meta.mocks,
    researchMd: (await readWorkflowFile(taskId, 'research')) ?? '',
  });
  return 'asked';
}
