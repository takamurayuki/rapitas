/**
 * shadow-answer
 *
 * Drafts what ラピ would answer to one waiting question pause, with and without
 * past knowledge, and stores both drafts. Only an unanswered pause is drafted,
 * so the operator's answer never reaches the draft. NOT responsible for
 * applying an answer (nothing of the task is written) or for judging.
 */
import type { AnswerChooser } from '../../assistant/evidence/answer-question';
import type { LessonsReader } from '../../assistant/lessons-source';
import type { OperationalFactsReader } from '../../assistant/operational-facts-source';
import { isAnswerRow } from '../answer-records/answer-record-group';
import type { TransitionRow } from '../answer-records/answer-record-collect';
import { draftShadow, sha256 } from './shadow-draft';
import { createShadowRowOnce, readTaskTransitions } from './shadow-records';
import { ANSWER_HEADING, type ShadowDb, type ShadowTx } from './shadow-types';

/** Replacements and test seams of one draft. */
export interface ShadowAnswerDeps {
  chooser?: AnswerChooser;
  lessonsReader?: LessonsReader;
  /** Reads the operational facts given to a choice draft; the real page when absent. */
  factsReader?: OperationalFactsReader;
  now?: Date;
  /** Called once an eligible pause starts drafting (the pass counts model use). */
  onDraftStart?: () => void;
  /** Test seam: after the existing key is read, inside the save. */
  afterRead?: () => Promise<void>;
  /** Test seam: after the drafts, before the save. */
  beforeSave?: () => Promise<void>;
}

interface Snapshot {
  rows: TransitionRow[];
  pause: TransitionRow;
  content: string;
  themeId: number | null;
}

/**
 * The pause and its question, only while no answer can be in them: the task
 * waits, this is its newest pause, no answer transition followed it and the
 * question carries no appended answer.
 */
async function readUnanswered(
  db: Pick<ShadowTx, 'task' | 'workflowTransition' | 'workflowFile'>,
  taskId: number,
  pauseTransitionId: number,
): Promise<Snapshot | null> {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { id: true, workflowStatus: true, themeId: true },
  });
  if (task?.workflowStatus !== 'awaiting_question') return null;
  const rows = await readTaskTransitions(db, taskId);
  const pauses = rows.filter((t) => t.toStatus === 'awaiting_question');
  const pause = pauses[pauses.length - 1];
  if (!pause || pause.id !== pauseTransitionId) return null;
  if (rows.some((t) => t.id > pause.id && isAnswerRow(t))) return null;
  const file = await db.workflowFile.findFirst({
    where: { taskId, fileType: 'question' },
    select: { content: true },
  });
  if (!file || ANSWER_HEADING.test(file.content)) return null;
  return { rows, pause, content: file.content, themeId: task.themeId };
}

/**
 * Draft and store the shadow answer of one pause.
 *
 * @param db - Prisma client slice. / クライアント
 * @param taskId - Task id. / タスクID
 * @param pauseTransitionId - The `awaiting_question` transition. / 停止の遷移ID
 * @param deps - Replacements and test seams. / 差し替え
 * @returns `ineligible` (already answered or moved on), `discarded` (it moved on
 *   while drafting), `exists` or `created`. / 結果
 * @throws When the DB cannot be read or written; nothing is stored then. / DB の失敗
 */
export async function generateShadowAnswer(
  db: ShadowDb,
  taskId: number,
  pauseTransitionId: number,
  deps: ShadowAnswerDeps = {},
): Promise<'created' | 'exists' | 'discarded' | 'ineligible'> {
  const snapshot = await readUnanswered(db, taskId, pauseTransitionId);
  if (!snapshot) return 'ineligible';
  const { content, pause, themeId } = snapshot;
  deps.onDraftStart?.();
  // Evidence older than the pause only, so this pause's answer is never searched.
  const drafted = await draftShadow({ content, taskId, themeId, pause }, deps);
  await deps.beforeSave?.();
  if (!drafted) return 'discarded';
  return createShadowRowOnce(
    db,
    {
      version: 1,
      key: `pause:${pause.id}`,
      taskId,
      pauseTransitionId: pause.id,
      pausedAt: pause.createdAt.toISOString(),
      state: 'pending',
      ...drafted,
      verdicts: null,
      closedReason: null,
      answeredAt: null,
      judgedAt: null,
    },
    {
      afterRead: deps.afterRead,
      // The model calls take a while; the operator may have answered meanwhile.
      confirm: async (tx) => {
        const again = await readUnanswered(tx, taskId, pauseTransitionId);
        return again !== null && sha256(again.content) === drafted.questionSha256;
      },
    },
  );
}
