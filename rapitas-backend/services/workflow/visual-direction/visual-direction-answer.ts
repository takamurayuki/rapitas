/**
 * visual-direction-answer
 *
 * Validates and applies a person's answer to the visual-direction question
 * (task 2061), under the same names as the screen-mock answer modules so the
 * resume dispatch can treat them alike. Not responsible for the HTTP request or
 * for resuming the task.
 */
import { prisma } from '../../../config';
import { ValidationError } from '../../../middleware/error-handler';
import { writeTaskCriteria, type CriteriaWriteDb } from '../../task/task-criteria-write';
import { criteriaListsOf } from '../../task/task-criteria-revision';
import { assertMockComments } from '../screen-mock/screen-mock-comments';
import { SCREEN_MOCK_KEYS } from '../screen-mock/screen-mock-question';
import type { TransitionActor } from '../transition-recorder';
import { askVisualDirection } from './visual-direction-generate';
import { VISUAL_CAUSES, readVisualMeta, type VisualMeta } from './visual-direction-question';
import { writeVisualRow } from './visual-direction-store';

/** The completion criterion a chosen direction adds to the asking task. */
export const VISUAL_CRITERION =
  'docs/design/visual.md と docs/design/visual.css を、指示「見た目の決まり」の内容のまま作り、アプリの全体スタイルから docs/design/visual.css を読み込む';

type Selections = { questionId: string; selectedKey: string | null }[] | undefined;

/** Inputs of {@link assertScreenMockAnswer}. */
export interface VisualAnswerInput {
  actor: TransitionActor | string;
  answer?: string;
  selections: Selections;
  meta: Record<string, unknown> | null | undefined;
  comments?: unknown;
}

function chosenKey(input: VisualAnswerInput, meta: VisualMeta): string {
  if (input.actor !== 'user') throw new ValidationError('見た目の選択は人だけが回答できます。');
  if (input.selections?.length !== 1) throw new ValidationError('案を1つだけ選んでください。');
  const { questionId, selectedKey } = input.selections[0];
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
export function assertScreenMockAnswer(input: VisualAnswerInput): string {
  const key = chosenKey(input, readVisualMeta(input.meta));
  if (assertMockComments(input.comments).length > 0 && !key.startsWith('mock-')) {
    throw new ValidationError('この回答にはコメントを付けられません。');
  }
  if (key === SCREEN_MOCK_KEYS.none && !(input.answer ?? '').trim()) {
    throw new ValidationError('「どれも違う」を選ぶときは、理由を書いてください。');
  }
  return key;
}

/**
 * Apply a checked answer: a picked direction is recorded together with the
 * completion criterion; otherwise the next round is made.
 *
 * @param input - The same input that passed {@link assertScreenMockAnswer} / 検証済みの回答
 * @returns 'resume' when a direction was chosen, 'asked' for a new round / 次の動き
 */
export async function applyScreenMockAnswer(
  input: VisualAnswerInput & { pauseId?: number; taskId: number },
): Promise<'resume' | 'asked'> {
  const meta = readVisualMeta(input.meta);
  const key = assertScreenMockAnswer(input);
  const taskId = input.taskId;
  const mock = meta.mocks.find((m) => m.id === key);
  if (!mock) {
    await askVisualDirection(taskId, {
      round: meta.round + 1,
      fromStatus: 'awaiting_question',
      rejections:
        key === SCREEN_MOCK_KEYS.none
          ? [...meta.rejections, { round: meta.round, reason: (input.answer ?? '').trim() }]
          : meta.rejections,
      previous: meta.mocks,
    });
    return 'asked';
  }
  await prisma.$transaction(async (tx) => {
    await writeVisualRow(
      {
        taskId,
        fromStatus: 'awaiting_question',
        // NOTE: Not awaiting_question — the latest such row is taken as the pending pause.
        toStatus: 'draft',
        actor: 'user',
        cause: VISUAL_CAUSES.chosen,
        metadata: {
          round: meta.round,
          mockId: mock.id,
          system: mock.system,
          summary: mock.summary,
          style: mock.style,
          comments: assertMockComments(input.comments),
          ...(input.pauseId ? { questionTransitionId: input.pauseId } : {}),
        },
      },
      tx,
    );
    const row = await tx.task.findUnique({
      where: { id: taskId },
      select: { goals: true, constraints: true, acceptanceCriteria: true },
    });
    if (!row) throw new ValidationError('タスクが見つかりません。');
    const current = criteriaListsOf(row).acceptanceCriteria;
    if (current.includes(VISUAL_CRITERION)) return;
    const written = await writeTaskCriteria(tx as unknown as CriteriaWriteDb, {
      taskId,
      next: { acceptanceCriteria: [...current, VISUAL_CRITERION] },
      actor: 'user:visual_direction',
      reason: 'visual_direction_chosen',
    });
    // NOTE: Thrown so the choice is not saved without its criterion.
    if (!written.ok)
      throw new ValidationError(`完了条件を追加できませんでした（${written.reason}）`);
  });
  return 'resume';
}
