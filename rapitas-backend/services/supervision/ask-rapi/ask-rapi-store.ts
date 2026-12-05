/**
 * ask-rapi-store
 *
 * Every write of a mid-run question to ラピ (task 1605): one `AssistantAction`
 * row per question under the answer-record capability of 1603, key
 * `ask:<askId>`. The receipt is serialised on the Task row so the per-execution
 * count and the duplicate check cannot be raced; a row leaves `proposed` only
 * through a conditional update, so the first writer (answer, refusal or
 * deadline) wins and later ones are dropped. NOT responsible for judging.
 */
import {
  ANSWER_RECORD_CAPABILITY,
  ASK_RAPI_KEY_PREFIX,
  type AskRapiRecord,
} from '../answer-records/answer-record-types';

/** `AssistantAction.status` of a question still waiting for ラピ. */
export const ASK_PENDING_STATUS = 'proposed';
/** `argumentsJson` prefix shared by every ask row (the key is written first). */
export const ASK_ARGS_PREFIX = `{"key":"${ASK_RAPI_KEY_PREFIX}`;

/** One ask row as read. */
export interface AskRow {
  id: number;
  status: string;
  argumentsJson: string | null;
  resultJson: string | null;
}

/** The transaction slice the receipt writes through. */
export interface AskRapiTx {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  assistantAction: {
    findMany(args: unknown): Promise<AskRow[]>;
    create(args: unknown): Promise<{ id: number }>;
  };
}

/** The slice of the Prisma client the store uses. */
export interface AskRapiStoreDb {
  $transaction<T>(fn: (tx: AskRapiTx) => Promise<T>): Promise<T>;
  assistantAction: {
    findMany(args: unknown): Promise<AskRow[]>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
}

/** A stored ask with its row id and row status. */
export interface StoredAsk {
  id: number;
  status: string;
  record: AskRapiRecord;
}

/** What the receipt stores: the row status and the record. */
export interface AskDraft {
  status: 'proposed' | 'refused';
  record: AskRapiRecord;
}

/** Test seam: runs after the execution's rows are read, before anything is written. */
export interface AskStoreHooks {
  afterRead?: () => Promise<void>;
}

/**
 * Parse one ask row; null when it is not a readable ask record.
 *
 * @param row - AssistantAction row. / 行
 * @returns The stored ask, or null. / 記録
 */
export function parseAskRow(row: AskRow): StoredAsk | null {
  try {
    const record = JSON.parse(row.resultJson ?? '') as AskRapiRecord;
    if (record?.kind !== 'ask_rapi' || !record.key?.startsWith(ASK_RAPI_KEY_PREFIX)) return null;
    return { id: row.id, status: row.status, record };
  } catch {
    return null;
  }
}

const argsOf = (key: string) => JSON.stringify({ key });

/**
 * Store a new question, or return the pending one with the same body from the
 * same execution. `build` receives how many questions the execution already
 * asked (refusals included), read under the Task row's write order.
 *
 * @param db - Prisma client. / クライアント
 * @param input - Task, execution, body hash and the draft builder. / 受付の内容
 * @param hooks - Test seam. / テスト用の差し込み口
 * @returns The stored ask and whether it is new. / 保存した記録と新規かどうか
 * @throws When the row cannot be written; nothing is left behind. / 書けなかったとき
 */
export async function insertAsk(
  db: AskRapiStoreDb,
  input: {
    taskId: number;
    executionId: number | null;
    questionSha256: string;
    build: (askCount: number) => AskDraft;
  },
  hooks: AskStoreHooks = {},
): Promise<{ created: boolean; ask: StoredAsk }> {
  return db.$transaction(async (tx) => {
    // NOTE: Same-value write so a concurrent receipt waits here (answer-record-store.ts:64).
    // Raw SQL because a Prisma update would bump Task.updatedAt.
    await tx.$executeRaw`UPDATE "Task" SET "id" = "id" WHERE "id" = ${input.taskId}`;
    const rows = await tx.assistantAction.findMany({
      where: {
        capabilityId: ANSWER_RECORD_CAPABILITY,
        taskId: input.taskId,
        argumentsJson: { startsWith: ASK_ARGS_PREFIX },
      },
      select: { id: true, status: true, argumentsJson: true, resultJson: true },
      orderBy: { id: 'asc' },
    });
    const ofExecution =
      input.executionId === null
        ? []
        : rows
            .map(parseAskRow)
            .filter((a): a is StoredAsk => a?.record.executionId === input.executionId);
    await hooks.afterRead?.();
    const same = ofExecution.find(
      (a) => a.status === ASK_PENDING_STATUS && a.record.questionSha256 === input.questionSha256,
    );
    if (same) return { created: false, ask: same };
    const draft = input.build(ofExecution.length);
    const created = await tx.assistantAction.create({
      data: {
        capabilityId: ANSWER_RECORD_CAPABILITY,
        status: draft.status,
        taskId: input.taskId,
        argumentsJson: argsOf(draft.record.key),
        resultJson: JSON.stringify(draft.record),
        createdAt: new Date(draft.record.askedAt),
      },
    });
    return { created: true, ask: { id: created.id, status: draft.status, record: draft.record } };
  });
}

/**
 * Read one ask of a task by its id; null when the task has no such ask.
 *
 * @param db - Prisma client. / クライアント
 * @param taskId - Task the ask must belong to. / タスク
 * @param askId - Ask id. / 質問ID
 * @returns The stored ask, or null. / 記録
 */
export async function readAsk(
  db: Pick<AskRapiStoreDb, 'assistantAction'>,
  taskId: number,
  askId: string,
): Promise<StoredAsk | null> {
  const rows = await db.assistantAction.findMany({
    where: {
      capabilityId: ANSWER_RECORD_CAPABILITY,
      taskId,
      argumentsJson: argsOf(`${ASK_RAPI_KEY_PREFIX}${askId}`),
    },
    select: { id: true, status: true, argumentsJson: true, resultJson: true },
    orderBy: { id: 'asc' },
  });
  const row = rows[0];
  return row ? parseAskRow(row) : null;
}

/**
 * Settle a pending ask. Only the first writer wins: the update matches the row
 * only while it is still `proposed`.
 *
 * @param db - Prisma client. / クライアント
 * @param ask - The pending ask as stored. / 未確定の記録
 * @param status - Row status to set. / 行の状態
 * @param patch - Record fields to set. / 記録の更新
 * @returns True when this call settled it. / 確定させたら true
 */
export async function finalizeAsk(
  db: Pick<AskRapiStoreDb, 'assistantAction'>,
  ask: StoredAsk,
  status: 'executed' | 'refused',
  patch: Partial<AskRapiRecord>,
): Promise<boolean> {
  const record: AskRapiRecord = { ...ask.record, ...patch };
  const { count } = await db.assistantAction.updateMany({
    where: { id: ask.id, status: ASK_PENDING_STATUS },
    data: { status, resultJson: JSON.stringify(record) },
  });
  return count === 1;
}

/**
 * Settle a pending ask whose deadline has passed as `timed_out` (a server
 * restart leaves such rows behind), and return the row as it now stands.
 *
 * @param db - Prisma client. / クライアント
 * @param ask - The ask as read. / 記録
 * @param now - Clock. / 現在時刻
 * @returns The ask after the check. / 確認後の記録
 */
export async function expireIfDue(
  db: Pick<AskRapiStoreDb, 'assistantAction'>,
  ask: StoredAsk,
  now: Date,
): Promise<StoredAsk> {
  if (ask.status !== ASK_PENDING_STATUS) return ask;
  if (now.getTime() <= new Date(ask.record.deadlineAt).getTime()) return ask;
  await finalizeAsk(db, ask, 'refused', {
    outcome: 'timed_out',
    reason: 'deadline_passed',
    finishedAt: now.toISOString(),
  });
  const key = ask.record.key.slice(ASK_RAPI_KEY_PREFIX.length);
  return (await readAsk(db, ask.record.taskId, key)) ?? ask;
}

/**
 * Every ask asked since a time, for the daily report.
 *
 * @param db - Prisma client. / クライアント
 * @param since - Window start. / 集計の開始時刻
 * @returns Readable asks, and how many rows could not be read. / 記録と読めなかった件数
 */
export async function listAsksSince(
  db: Pick<AskRapiStoreDb, 'assistantAction'>,
  since: Date,
): Promise<{ asks: StoredAsk[]; unreadable: number }> {
  const rows = await db.assistantAction.findMany({
    where: {
      capabilityId: ANSWER_RECORD_CAPABILITY,
      argumentsJson: { startsWith: ASK_ARGS_PREFIX },
      createdAt: { gte: since },
    },
    select: { id: true, status: true, argumentsJson: true, resultJson: true },
    orderBy: { id: 'asc' },
  });
  const asks = rows.map(parseAskRow).filter((a): a is StoredAsk => a !== null);
  return { asks, unreadable: rows.length - asks.length };
}
