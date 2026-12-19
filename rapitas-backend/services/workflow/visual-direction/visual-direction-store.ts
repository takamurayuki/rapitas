/**
 * visual-direction-store
 *
 * Reads and writes the transition rows of the visual-direction flow (task 2061).
 * Writes throw on failure: a choice or a round that was not saved must not look
 * saved. Not responsible for generating or judging.
 */
import { prisma } from '../../../config';
import { readQuestionMetadata } from '../question-kind-resolver';
import { readStoredComments, type MockComment } from '../screen-mock/screen-mock-comments';
import { VISUAL_CAUSES, readVisualMeta, type VisualMeta } from './visual-direction-question';
import { readVisualStyle, type Variant, type VisualStyle } from './visual-direction-style';

/** The direction a person chose, as saved by the answer step. */
export interface VisualChoice {
  round: number;
  mockId: string;
  system: string;
  summary: string;
  style: VisualStyle;
  comments: MockComment[];
}

/** A transaction client or the Prisma client. */
export type VisualDb = Pick<typeof prisma, 'workflowTransition'>;

/**
 * Append one transition row of the flow.
 *
 * @param row - Task, statuses, actor, cause and metadata / 行
 * @param db - Client to write with, so callers can join a transaction / 書き込み先
 */
export async function writeVisualRow(
  row: {
    taskId: number;
    fromStatus: string;
    toStatus: string;
    actor: 'system' | 'user';
    cause: string;
    metadata: Record<string, unknown>;
  },
  db: VisualDb = prisma,
): Promise<void> {
  await db.workflowTransition.create({
    data: {
      ...row,
      phase: 'research',
      metadata: JSON.stringify(row.metadata),
      invariantViolation: false,
      invariantMessage: null,
    },
  });
}

/** Append one round; `previousStatus: draft` is where the answered task resumes. */
export async function recordVisualRound(
  taskId: number,
  fromStatus: string,
  meta: VisualMeta,
  db: VisualDb = prisma,
): Promise<void> {
  await writeVisualRow(
    {
      taskId,
      fromStatus,
      toStatus: 'awaiting_question',
      actor: 'system',
      cause: VISUAL_CAUSES.question,
      metadata: { previousStatus: 'draft', kind: 'execution_continuation', ...meta },
    },
    db,
  );
}

async function latestPause(db: VisualDb, taskId: number) {
  return db.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true, metadata: true },
  });
}

/**
 * Whether a task still waits for its visual-direction answer. A cancelled or
 * finished task no longer counts, so nothing waits on it for ever.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - The task that asked / 質問したタスク
 * @returns True while the question is open / 回答待ちなら true
 * @throws The database error when a read fails / 読み取り失敗
 */
export async function isVisualQuestionPending(
  db: VisualDb & Pick<typeof prisma, 'task'>,
  taskId: number,
): Promise<boolean> {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { status: true, workflowStatus: true },
  });
  if (!task || task.status === 'done' || task.status === 'cancelled') return false;
  if (task.workflowStatus !== 'awaiting_question') return false;
  return (await latestPause(db, taskId))?.cause === VISUAL_CAUSES.question;
}

/** Whether a round is still the newest, so a late result cannot overwrite a newer one. */
export async function isCurrentVisualRound(taskId: number, round: number): Promise<boolean> {
  const latest = await latestPause(prisma, taskId);
  if (latest?.cause !== VISUAL_CAUSES.question) return false;
  return readVisualMeta(readQuestionMetadata(latest.metadata)).round === round;
}

/**
 * Read the direction chosen on this task.
 *
 * @param taskId - Task / タスク
 * @returns The choice, or null when none was made here / 選択。無ければ null
 * @throws {Error} A choice is recorded but cannot be used, so no role starts without it / 記録はあるが使えない
 */
export async function readVisualChoice(taskId: number): Promise<VisualChoice | null> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: VISUAL_CAUSES.chosen },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  if (!row) return null;
  const meta = readQuestionMetadata(row.metadata);
  const { round, mockId, system, summary, comments } = meta;
  const variant = Number(String(mockId).replace('mock-', '')) as Variant;
  const read = [1, 2, 3].includes(variant) ? readVisualStyle(meta.style, variant) : null;
  if (!read?.ok || typeof round !== 'number') {
    throw new Error(`The chosen visual direction of task ${taskId} cannot be used`);
  }
  return {
    round,
    mockId: String(mockId),
    system: String(system ?? ''),
    summary: String(summary ?? ''),
    style: read.style,
    comments: readStoredComments(comments),
  };
}
