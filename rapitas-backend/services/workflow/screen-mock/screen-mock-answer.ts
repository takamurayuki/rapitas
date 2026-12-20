/**
 * screen-mock-answer
 *
 * Validates and applies a person's answer to the screen-mock question (#1913):
 * picking a mock records it and lets the task go on to its plan; 「どれも違う」
 * with a reason (or a regenerate) raises the next round, keeping the earlier
 * rounds in their transitions. Not responsible for the HTTP request or for the
 * resume that follows a chosen mock.
 */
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
import { askScreenMock } from './screen-mock-settle';
import { MAX_COMMENTS_TOTAL, assertMockComments, type MockComment } from './screen-mock-comments';
import {
  applySingleAnswer,
  loadMockTask,
  singleAllowedKeys,
  startSingleFromThree,
} from './screen-mock-single-answer';

type Selections = { questionId: string; selectedKey: string | null }[] | undefined;

/** Inputs of {@link assertScreenMockAnswer}. */
export interface ScreenMockAnswerInput {
  actor: TransitionActor | string;
  answer?: string;
  selections: Selections;
  meta: Record<string, unknown> | null | undefined;
  /** The `comments` item of the request, unchecked (#1965). */
  comments?: unknown;
}

function chosenKey(input: ScreenMockAnswerInput, meta: ScreenMockMeta): string {
  if (input.actor !== 'user') throw new ValidationError('画面モックの質問は人だけが回答できます。');
  if (input.selections?.length !== 1) throw new ValidationError('案を1つだけ選んでください。');
  const { questionId, selectedKey } = input.selections[0];
  // A second answer to an earlier round names the old question id and stops here.
  if (questionId !== meta.questionId)
    throw new ValidationError('この質問は新しい回に置き換わりました。');
  const allowed =
    meta.variant === 'single'
      ? singleAllowedKeys(meta)
      : meta.state === 'ready'
        ? [...meta.mocks.map((m) => m.id), SCREEN_MOCK_KEYS.none]
        : [SCREEN_MOCK_KEYS.regenerate];
  if (!selectedKey || !allowed.includes(selectedKey)) {
    throw new ValidationError('選べない案です。');
  }
  return selectedKey;
}

/** Which answers take comments, and how many: a plain choice may have none or some. */
function checkComments(key: string, meta: ScreenMockMeta, comments: MockComment[]): void {
  const n = comments.length;
  const takes = key.startsWith('mock-') || key === SCREEN_MOCK_KEYS.sendComments;
  if (!takes && n > 0) throw new ValidationError('この回答にはコメントを付けられません。');
  if (key === SCREEN_MOCK_KEYS.sendComments) {
    if (n === 0) throw new ValidationError('送るコメントがありません。');
    if ((meta.comments?.length ?? 0) + n > MAX_COMMENTS_TOTAL) {
      throw new ValidationError(`コメントは全部で${MAX_COMMENTS_TOTAL}件までです。`);
    }
  }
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
  checkComments(key, meta, assertMockComments(input.comments));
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
  const comments = assertMockComments(input.comments);
  if (meta.variant === 'single') {
    return applySingleAnswer(key, { taskId, pauseId: input.pauseId, meta, comments });
  }
  const mock = meta.mocks.find((m) => m.id === key);
  // A2: comments on a picked mock re-draw that mock alone instead of choosing it.
  if (mock && comments.length > 0) {
    await startSingleFromThree({ taskId, pauseId: input.pauseId, meta, comments }, mock);
    return 'asked';
  }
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
  await askScreenMock(await loadMockTask(taskId), {
    round: meta.round + 1,
    fromStatus: 'awaiting_question',
    rejections,
    previous: meta.mocks,
    researchMd: (await readWorkflowFile(taskId, 'research')) ?? '',
  });
  return 'asked';
}
