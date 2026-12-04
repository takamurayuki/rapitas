/**
 * answer-record-store
 *
 * Saves answer records as `AssistantAction` rows (capability
 * `supervision.answer-record`), one row per record key: creates a missing
 * key, refreshes the stored record of an existing one. No schema change, so
 * the key's uniqueness is kept here, under the Task row's write order.
 */
import { createLogger } from '../../../config/logger';
import { ANSWER_RECORD_CAPABILITY, type AnswerRecord } from './answer-record-types';

const log = createLogger('supervision:answer-records');

interface ActionRow {
  id: number;
  argumentsJson: string | null;
}

/** The transaction-scoped slice the store writes through. */
export interface AnswerRecordTx {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  assistantAction: {
    findMany(args: unknown): Promise<ActionRow[]>;
    create(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
  };
}

/** The slice of the Prisma client the store uses. */
export interface AnswerRecordWriteDb {
  $transaction<T>(fn: (tx: AnswerRecordTx) => Promise<T>): Promise<T>;
}

/** Counts of one save. `failed` counts records whose task's transaction rolled back. */
export interface UpsertResult {
  created: number;
  updated: number;
  failed: number;
}

/** Test seam: runs after the existing keys are read, before anything is written. */
export interface UpsertHooks {
  afterRead?: (taskId: number) => Promise<void>;
}

function keyOf(row: ActionRow): string | null {
  try {
    const parsed = JSON.parse(row.argumentsJson ?? '');
    return typeof parsed?.key === 'string' ? parsed.key : null;
  } catch {
    return null;
  }
}

async function saveTask(
  tx: AnswerRecordTx,
  taskId: number,
  records: AnswerRecord[],
  hooks: UpsertHooks,
): Promise<{ created: number; updated: number }> {
  // NOTE: Same-value write first so a second run waits here and reads our rows.
  // Raw SQL because a Prisma update would bump Task.updatedAt, which the
  // question-staleness guards read.
  await tx.$executeRaw`UPDATE "Task" SET "id" = "id" WHERE "id" = ${taskId}`;
  const rows = await tx.assistantAction.findMany({
    where: { capabilityId: ANSWER_RECORD_CAPABILITY, taskId },
    select: { id: true, argumentsJson: true },
    orderBy: { id: 'asc' },
  });
  // Keys compared after JSON.parse, so key order in the stored JSON never matters.
  const existing = new Map<string, number>();
  for (const r of rows) {
    const key = keyOf(r);
    if (key !== null && !existing.has(key)) existing.set(key, r.id);
  }
  await hooks.afterRead?.(taskId);
  let created = 0;
  let updated = 0;
  for (const record of records) {
    const id = existing.get(record.key);
    const resultJson = JSON.stringify(record);
    if (id === undefined) {
      await tx.assistantAction.create({
        data: {
          capabilityId: ANSWER_RECORD_CAPABILITY,
          status: 'executed',
          taskId,
          argumentsJson: JSON.stringify({ key: record.key }),
          resultJson,
          // The answer's time, so a backfill does not crowd the recent-actions list.
          createdAt: new Date(record.answeredAt),
        },
      });
      existing.set(record.key, -1);
      created += 1;
    } else if (id >= 0) {
      await tx.assistantAction.update({ where: { id }, data: { resultJson } });
      updated += 1;
    }
  }
  return { created, updated };
}

/**
 * Create or refresh the stored records, one transaction per task. A task whose
 * transaction fails is counted in `failed` and leaves nothing of its own behind;
 * the other tasks are still saved.
 *
 * @param db - Prisma client (tests pass a SQLite one). / Prisma クライアント
 * @param records - Records to save. / 保存する記録
 * @param hooks - Test seam. / テスト用の差し込み口
 * @returns Created, updated and failed counts. / 件数
 */
export async function upsertAnswerRecords(
  db: AnswerRecordWriteDb,
  records: AnswerRecord[],
  hooks: UpsertHooks = {},
): Promise<UpsertResult> {
  const byTask = new Map<number, AnswerRecord[]>();
  for (const r of records) byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r]);
  const total: UpsertResult = { created: 0, updated: 0, failed: 0 };
  for (const [taskId, list] of byTask) {
    try {
      const r = await db.$transaction((tx) => saveTask(tx, taskId, list, hooks));
      total.created += r.created;
      total.updated += r.updated;
    } catch (err) {
      log.warn({ err, taskId }, '[answer-records] could not save the records of a task');
      total.failed += list.length;
    }
  }
  return total;
}
