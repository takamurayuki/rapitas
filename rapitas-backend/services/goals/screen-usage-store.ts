/**
 * screen-usage-store
 *
 * The records of the 14-day screen usage follow-up (#2285), kept in ActivityLog so that
 * deleting every notification cannot make the question be sent twice. Not responsible
 * for deciding when to ask or what an answer leads to.
 */
import type { PrismaInstance } from '../notes/note-record';

/** One action per thing that happens at most once for a task. */
export const SCREEN_USAGE_ACTIONS = {
  asked: 'screen_usage_asked',
  answered: 'screen_usage_answered',
  filed: 'screen_usage_filed',
  dismissed: 'screen_usage_dismissed',
} as const;

/** The three answers. */
export const SCREEN_USAGE_CHOICES = ['useful', 'inconvenient', 'unused'] as const;
export type ScreenUsageChoice = (typeof SCREEN_USAGE_CHOICES)[number];

/** What has been recorded for one task. */
export interface ScreenUsageRecords {
  asked: boolean;
  answer: { choice: ScreenUsageChoice; reason: string } | null;
  filedTaskId: number | null;
  dismissed: boolean;
}

type LogDb = Pick<PrismaInstance, 'activityLog'>;

/**
 * The shared client, loaded on use so the pure logic loads without a database.
 *
 * @param db - Replacement client / 差し替えるクライアント
 * @returns The client to use / 使うクライアント
 */
export async function resolveDb(db?: PrismaInstance): Promise<PrismaInstance> {
  return db ?? ((await import('../../config/database')).prisma as unknown as PrismaInstance);
}

function metadataOf(row: { metadata?: string | null }): Record<string, unknown> {
  try {
    return (JSON.parse(row.metadata ?? '{}') ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Read what was recorded for a task.
 *
 * @param db - Client or transaction / クライアント
 * @param taskId - Task / タスク
 * @returns The records / 記録
 * @throws When the rows cannot be read / 読めない場合
 */
export async function readScreenUsage(db: LogDb, taskId: number): Promise<ScreenUsageRecords> {
  const rows = await db.activityLog.findMany({
    where: { taskId, action: { in: Object.values(SCREEN_USAGE_ACTIONS) } },
    orderBy: { id: 'asc' },
  });
  const find = (action: string) => rows.find((row) => row.action === action);
  const answered = find(SCREEN_USAGE_ACTIONS.answered);
  const filed = find(SCREEN_USAGE_ACTIONS.filed);
  const meta = answered ? metadataOf(answered) : null;
  const choice = SCREEN_USAGE_CHOICES.find((c) => c === meta?.choice);
  const newTaskId = filed ? metadataOf(filed).newTaskId : null;
  return {
    asked: !!find(SCREEN_USAGE_ACTIONS.asked),
    answer:
      meta && choice
        ? { choice, reason: typeof meta.reason === 'string' ? meta.reason : '' }
        : null,
    filedTaskId: typeof newTaskId === 'number' ? newTaskId : null,
    dismissed: !!find(SCREEN_USAGE_ACTIONS.dismissed),
  };
}

/**
 * Write one record.
 *
 * @param db - Client or transaction / クライアント
 * @param task - Task id and its project / タスク
 * @param action - One of {@link SCREEN_USAGE_ACTIONS} / 記録の種類
 * @param metadata - What to keep with it / 添える値
 * @returns The new row id / 行の id
 */
export async function writeScreenUsage(
  db: LogDb,
  task: { id: number; projectId: number | null },
  action: string,
  metadata?: Record<string, unknown>,
): Promise<number> {
  const row = await db.activityLog.create({
    data: {
      taskId: task.id,
      projectId: task.projectId,
      action,
      ...(metadata ? { metadata: JSON.stringify(metadata) } : {}),
    },
  });
  return row.id;
}
