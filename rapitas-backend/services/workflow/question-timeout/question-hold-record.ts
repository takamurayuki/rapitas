/**
 * Question Hold Record
 *
 * Reads and writes the WorkflowTransition rows that say whether a task is held
 * (excluded from auto-run) because its question timed out without a choosable
 * recommendation (task 1654). Every row of this family uses the sentinel
 * `toStatus: 'question_timeout'` so the readers that look for the latest
 * `toStatus: 'awaiting_question'` pause never mistake one for a pause.
 * Not responsible for deciding to hold, or for touching Task.autoRunExcluded.
 */

/** Sentinel `toStatus` for every row written by the question-timeout pass. */
export const QUESTION_TIMEOUT_STATUS = 'question_timeout';

/** Causes of the hold family; the latest of the three decides whether the hold is active. */
export const QUESTION_HOLD_CAUSES = {
  held: 'question_held_no_recommendation',
  released: 'question_hold_released',
  expired: 'question_hold_expired',
} as const;

/** Cause recorded when the pass adopted a recommendation. */
export const QUESTION_AUTO_ADOPTED_CAUSE = 'question_auto_adopted';

/** Cause recorded (once per pause) before the pass sends its "waiting for a human" notice. */
export const QUESTION_TIMEOUT_NOTIFIED_CAUSE = 'question_timeout_notified';

/** Why a hold was placed. */
export type QuestionHoldReason =
  | 'no_recommendation'
  | 'free_text'
  | 'unparsable'
  | 'auto_adopt_cap'
  | 'criteria_changed';

/** Metadata stored on a `question_held_no_recommendation` row. */
export interface QuestionHoldMetadata {
  /** The `awaiting_question` transition the hold belongs to. / 保留した質問の停止記録ID */
  pauseTransitionId: number;
  reason: QuestionHoldReason;
  themeId: number | null;
}

/** Latest row of the hold family. */
export interface QuestionHoldRecord {
  id: number;
  cause: string;
  createdAt: Date;
  metadata: QuestionHoldMetadata | null;
}

interface TransitionModel {
  findFirst?: (args: unknown) => Promise<unknown>;
  create?: (args: unknown) => Promise<unknown>;
}

// Structural access: callers pass the Prisma client, a transaction client, or a
// test double that may not model workflowTransition at all.
function transitions(db: unknown): TransitionModel | undefined {
  return (db as { workflowTransition?: TransitionModel } | null)?.workflowTransition;
}

function parseMetadata(raw: unknown): QuestionHoldMetadata | null {
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!parsed || typeof parsed !== 'object') return null;
    const meta = parsed as Record<string, unknown>;
    if (typeof meta.pauseTransitionId !== 'number') return null;
    return {
      pauseTransitionId: meta.pauseTransitionId,
      reason: meta.reason as QuestionHoldReason,
      themeId: typeof meta.themeId === 'number' ? meta.themeId : null,
    };
  } catch {
    return null;
  }
}

/**
 * Read the latest row of the hold family for a task. Throws on a read failure
 * so each caller decides which way to fail.
 *
 * @param db - Prisma client or transaction client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @returns The latest row, or null when there is none / 最新の記録、無ければ null
 */
export async function readLatestQuestionHold(
  db: unknown,
  taskId: number,
): Promise<QuestionHoldRecord | null> {
  const model = transitions(db);
  if (!model?.findFirst) return null;
  const row = (await model.findFirst({
    where: { taskId, cause: { in: Object.values(QUESTION_HOLD_CAUSES) } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, cause: true, createdAt: true, metadata: true },
  })) as { id: number; cause: string; createdAt: Date; metadata: unknown } | null;
  if (!row) return null;
  return {
    id: row.id,
    cause: row.cause,
    createdAt: row.createdAt,
    metadata: parseMetadata(row.metadata),
  };
}

/**
 * Whether the task is currently held by a question timeout. A read failure
 * answers false, which callers read as "the exclusion is a human's" (the
 * behaviour from before holds existed).
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @returns True when the latest hold-family row is `held` / 保留が有効か
 */
export async function hasActiveQuestionHold(db: unknown, taskId: number): Promise<boolean> {
  try {
    const latest = await readLatestQuestionHold(db, taskId);
    return latest?.cause === QUESTION_HOLD_CAUSES.held;
  } catch {
    return false;
  }
}

/**
 * Whether an exclusion must be treated as a human's (or another automatic
 * writer's) rather than as a question hold alone. Fails toward "human" on a
 * read error so inheriting writers keep their pre-hold behaviour.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @param excluded - The task's current autoRunExcluded / 現在の除外フラグ
 * @returns True when excluded and the exclusion is not only a question hold / 人の除外か
 */
export async function isExcludedByOperator(
  db: unknown,
  taskId: number,
  excluded: boolean,
): Promise<boolean> {
  if (!excluded) return false;
  try {
    const latest = await readLatestQuestionHold(db, taskId);
    return latest?.cause !== QUESTION_HOLD_CAUSES.held;
  } catch {
    return true;
  }
}

/**
 * Hand an active hold over to someone else's exclusion decision, so the
 * release pass never undoes it. No-op when no hold is active. Throws when the
 * read or the write fails, so the caller can abort what it was about to do.
 *
 * @param db - Prisma client or transaction client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @param by - Who took the exclusion over / 引き継いだ書き手
 * @returns True when an expiry row was written / 失効を書いたか
 * @throws {Error} When the hold could not be read or the expiry not written / 読み書き失敗時
 */
export async function expireQuestionHold(
  db: unknown,
  taskId: number,
  by: string,
): Promise<boolean> {
  const model = transitions(db);
  if (!model?.create) return false;
  const latest = await readLatestQuestionHold(db, taskId);
  if (latest?.cause !== QUESTION_HOLD_CAUSES.held) return false;
  await model.create({
    data: {
      taskId,
      fromStatus: 'awaiting_question',
      toStatus: QUESTION_TIMEOUT_STATUS,
      actor: 'system',
      cause: QUESTION_HOLD_CAUSES.expired,
      metadata: JSON.stringify({ holdTransitionId: latest.id, by }),
    },
  });
  return true;
}
