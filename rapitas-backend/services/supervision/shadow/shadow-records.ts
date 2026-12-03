/**
 * shadow-records
 *
 * DB access of the shadow answers: one task's answer records rebuilt from its
 * transitions, the stored shadow rows, the create-once of a row and the fix of
 * its verdict. NOT responsible for drafting or judging.
 */
import { BOUNCE_CAUSES } from '../../self-improvement/loop-metrics';
import { buildTaskRecords, type TransitionRow } from '../answer-records/answer-record-collect';
import { isAnswerRow } from '../answer-records/answer-record-group';
import { ANSWER_CAUSES, type AnswerRecord } from '../answer-records/answer-record-types';
import {
  SHADOW_ANSWER_CAPABILITY,
  type ShadowActionRow,
  type ShadowDb,
  type ShadowRow,
  type ShadowTx,
} from './shadow-types';

/**
 * A task's answers, bounces, pauses and completions, ascending by id.
 *
 * @param db - Client or transaction. / クライアント
 * @param taskId - Task id. / タスクID
 * @returns The transitions the answer records are built from. / 遷移
 */
export function readTaskTransitions(
  db: Pick<ShadowTx, 'workflowTransition'>,
  taskId: number,
): Promise<TransitionRow[]> {
  return db.workflowTransition.findMany({
    where: {
      taskId,
      OR: [
        { cause: { in: [...ANSWER_CAUSES, ...BOUNCE_CAUSES] } },
        { toStatus: 'awaiting_question' },
        { toStatus: 'completed' },
      ],
    },
    orderBy: { id: 'asc' },
  });
}

/**
 * The answers of one pause (those before the next pause) and that next pause.
 *
 * @param rows - The task's transitions, ascending by id. / タスクの遷移
 * @param pauseTransitionId - The pause. / 停止の遷移ID
 * @returns Answer rows and the next pause, if any. / 回答の遷移と次の停止
 */
export function answersAfter(rows: TransitionRow[], pauseTransitionId: number) {
  const nextPause = rows.find(
    (t) => t.toStatus === 'awaiting_question' && t.id > pauseTransitionId,
  );
  const answers = rows.filter(
    (t) => isAnswerRow(t) && t.id > pauseTransitionId && (!nextPause || t.id < nextPause.id),
  );
  return { nextPause, answers };
}

/**
 * Rebuild one task's answer records, the same way the backfill does.
 *
 * @param db - Prisma client slice. / クライアント
 * @param taskId - Task id. / タスクID
 * @param now - Time the outcomes are read at. / 結果を読む時刻
 * @returns The transitions and the records. / 遷移と回答の記録
 */
export async function readTaskRecords(
  db: ShadowDb,
  taskId: number,
  now: Date,
): Promise<{ rows: TransitionRow[]; records: AnswerRecord[] }> {
  const rows = await readTaskTransitions(db, taskId);
  const versions = await db.workflowFileVersion.findMany({
    where: { taskId, fileType: 'question' },
    select: { content: true, archivedAt: true },
    orderBy: { archivedAt: 'asc' },
  });
  const current = await db.workflowFile.findFirst({
    where: { taskId, fileType: 'question' },
    select: { content: true },
  });
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { id: true, workflowStatus: true, themeId: true },
  });
  const records = buildTaskRecords({
    taskId,
    rows,
    versions,
    current: current?.content ?? null,
    taskStatus: task ? task.workflowStatus : undefined,
    now,
  });
  return { rows, records };
}

/** A stored row with its AssistantAction id. */
export interface StoredShadow {
  id: number;
  row: ShadowRow;
  /** `resultJson` as read, the condition of a missed row's update. */
  raw: string;
}

function parse(action: ShadowActionRow): ShadowRow | null {
  try {
    const row = JSON.parse(action.resultJson ?? '') as ShadowRow;
    return typeof row?.key === 'string' && typeof row.state === 'string' ? row : null;
  } catch {
    return null;
  }
}

/**
 * Stored shadow rows. Rows that cannot be parsed are counted, never dropped
 * silently: a lost miss would make a kind look better than it is.
 *
 * @param db - Prisma client slice. / クライアント
 * @param opts - `pendingOnly` reads only unjudged rows. / 絞り込み
 * @returns Parsed rows and the unreadable count. / 行と読めない件数
 */
export async function readShadowRows(
  db: Pick<ShadowDb, 'assistantAction'>,
  opts: { pendingOnly?: boolean } = {},
): Promise<{ stored: StoredShadow[]; unreadable: number }> {
  const actions = await db.assistantAction.findMany({
    where: {
      capabilityId: SHADOW_ANSWER_CAPABILITY,
      ...(opts.pendingOnly ? { status: 'proposed' } : {}),
    },
    select: { id: true, argumentsJson: true, resultJson: true },
    orderBy: { id: 'asc' },
  });
  const stored: StoredShadow[] = [];
  let unreadable = 0;
  for (const action of actions) {
    const row = parse(action);
    if (row) stored.push({ id: action.id, row, raw: action.resultJson ?? '' });
    else unreadable += 1;
  }
  return { stored, unreadable };
}

/** `argumentsJson` of the row for one key. */
export const argumentsFor = (key: string) => JSON.stringify({ key });

/** Checks and test seams of one create. */
export interface CreateOptions {
  /** Runs in the same transaction; false throws the row away. */
  confirm?: (tx: ShadowTx) => Promise<boolean>;
  /** Test seam: runs after the existing key is looked up. */
  afterRead?: () => Promise<void>;
}

/**
 * Create the row of a pause unless it already has one.
 *
 * @param db - Prisma client slice. / クライアント
 * @param row - Row to store. / 保存する行
 * @param opts - Confirmation and test seam. / 再確認
 * @returns `created`, `exists`, or `discarded` when the confirmation failed. / 結果
 */
export function createShadowRowOnce(
  db: ShadowDb,
  row: ShadowRow,
  opts: CreateOptions = {},
): Promise<'created' | 'exists' | 'discarded'> {
  return db.$transaction(async (tx) => {
    // NOTE: Same-value write first so a second run waits here and reads our row.
    // Raw SQL because a Prisma update would bump Task.updatedAt.
    await tx.$executeRaw`UPDATE "Task" SET "id" = "id" WHERE "id" = ${row.taskId}`;
    const existing = await tx.assistantAction.findMany({
      where: { capabilityId: SHADOW_ANSWER_CAPABILITY, taskId: row.taskId },
      select: { id: true, argumentsJson: true },
    });
    await opts.afterRead?.();
    const args = argumentsFor(row.key);
    if (existing.some((a) => a.argumentsJson === args)) return 'exists' as const;
    if (opts.confirm && !(await opts.confirm(tx))) return 'discarded' as const;
    await tx.assistantAction.create({
      data: {
        capabilityId: SHADOW_ANSWER_CAPABILITY,
        status: row.state === 'pending' ? 'proposed' : 'executed',
        taskId: row.taskId,
        argumentsJson: args,
        resultJson: JSON.stringify(row),
        // The pause's time, so these rows do not crowd the recent-actions list.
        createdAt: new Date(row.pausedAt),
      },
    });
    return 'created' as const;
  });
}

/**
 * Fix a pending row to its final state. The first fix wins.
 *
 * @param db - Prisma client slice. / クライアント
 * @param id - AssistantAction id. / 行のID
 * @param row - Final row. / 確定する行
 * @returns True when this call fixed it. / この呼び出しで確定したら true
 */
export async function fixShadowRow(db: ShadowDb, id: number, row: ShadowRow): Promise<boolean> {
  const { count } = await db.assistantAction.updateMany({
    where: { id, status: 'proposed' },
    data: { status: 'executed', resultJson: JSON.stringify(row) },
  });
  return count > 0;
}

/**
 * Replace a missed row, only while it still holds what was read. The first write wins.
 *
 * @param db - Prisma client slice. / クライアント
 * @param read - The row as it was read. / 読んだ時の行
 * @param row - Replacement. / 置き換える行
 * @returns True when this call wrote it. / この呼び出しで書けたら true
 */
export async function updateMissedShadowRow(
  db: ShadowDb,
  read: Pick<StoredShadow, 'id' | 'raw'>,
  row: ShadowRow,
): Promise<boolean> {
  const { count } = await db.assistantAction.updateMany({
    where: { id: read.id, status: 'executed', resultJson: read.raw },
    data: { resultJson: JSON.stringify(row) },
  });
  return count > 0;
}
