/**
 * wall-clock-streak
 *
 * Recognizes agent timeout messages and keeps the "timeouts in a row" record on
 * WorkflowTransition: adds a timeout, counts back to the last boundary, and cuts
 * the streak when a run ends another way (task 1715). Not responsible for halting
 * a task or notifying — see wall-clock-repeat-halt.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:wall-clock-streak');

/** Transition cause recorded for every wall-clock timeout of an agent run. */
export const WALL_CLOCK_TIMEOUT_CAUSE = 'wall_clock_timeout';
/** Transition cause recorded when a run ended another way, cutting the streak. */
export const WALL_CLOCK_STREAK_RESET_CAUSE = 'wall_clock_streak_reset';
/** NOTE: mirrors HALT_RELEASED_CAUSE in halt-release.ts; not imported to avoid a cycle. */
const HALT_RELEASED_CAUSE = 'halt_released';
/** A phase completed by any path, including runs outside the queue runner. */
const PHASE_COMPLETED_PREFIX = 'phase_completed:';
/** Only timeout and boundary rows are read, so this bounds the streak, not other traffic. */
const READ_LIMIT = 20;

// The three ways a run is cut short for time: the CLI wall-clock cap (claude), the
// no-output cap (codex / gemini) and the runner's own phase timeout.
const TIMEOUT_MESSAGE_PATTERN =
  /exceeded its wall-clock timeout|Execution timed out \(no output for \d+(?:\.\d+)?s\)|Phase execution timeout for task \d+ \(\d+ minutes\)/i;

/**
 * Whether a failure message is an agent timeout.
 *
 * @param error - The failure message. / 失敗メッセージ
 * @returns True for a timeout. / 時間切れなら true
 */
export function isWallClockTimeoutError(error: string | null | undefined): boolean {
  return !!error && TIMEOUT_MESSAGE_PATTERN.test(error);
}

interface StreakRow {
  cause: string;
  metadata: string | null;
}

function parseMeta(raw: string | null): { phase?: unknown; durationMs?: unknown } {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Timeout and boundary rows of the task, newest first. */
async function readStreakRows(prisma: PrismaClient, taskId: number): Promise<StreakRow[]> {
  return (await prisma.workflowTransition.findMany({
    where: {
      taskId,
      OR: [
        {
          cause: {
            in: [WALL_CLOCK_TIMEOUT_CAUSE, WALL_CLOCK_STREAK_RESET_CAUSE, HALT_RELEASED_CAUSE],
          },
        },
        { cause: { startsWith: PHASE_COMPLETED_PREFIX } },
      ],
    },
    orderBy: { id: 'desc' },
    take: READ_LIMIT,
    select: { cause: true, metadata: true },
  })) as StreakRow[];
}

/**
 * Record one timeout and count the timeouts of the same phase in a row, ending at a
 * release, a streak reset, a completed phase or a timeout of another phase. The
 * caller's state is read between the write and the count, so a release that lands
 * after that read is seen by the count or by the caller's conditional write.
 *
 * @param prisma - Database client. / DB クライアント
 * @param taskId - Task that timed out. / 対象タスク
 * @param record - Phase, elapsed time and masked output tail. / 段階・時間・出力末尾
 * @param readState - The caller's state read. / 呼び出し元の状態読み取り
 * @returns The count, each run's duration (oldest first) and the state. / 回数・時間・状態
 * @throws When the row cannot be written or read. / 書き込み・読み取りに失敗した場合
 */
export async function recordTimeoutAndCount<T>(
  prisma: PrismaClient,
  taskId: number,
  record: { phase: string; durationMs: number | null; outputTail: string },
  readState: () => Promise<T>,
): Promise<{ count: number; durationsMs: Array<number | null>; state: T }> {
  await prisma.workflowTransition.create({
    data: {
      taskId,
      fromStatus: record.phase,
      toStatus: record.phase,
      actor: 'system',
      cause: WALL_CLOCK_TIMEOUT_CAUSE,
      metadata: JSON.stringify(record),
    },
  });
  const state = await readState();
  const durationsMs: Array<number | null> = [];
  for (const row of await readStreakRows(prisma, taskId)) {
    if (row.cause !== WALL_CLOCK_TIMEOUT_CAUSE) break;
    const meta = parseMeta(row.metadata);
    if (meta.phase !== record.phase) break;
    durationsMs.unshift(typeof meta.durationMs === 'number' ? meta.durationMs : null);
  }
  return { count: durationsMs.length, durationsMs, state };
}

/**
 * Cut the streak after a run that ended another way. Writes a row only when a timeout
 * is still open, so ordinary tasks gain no rows. Never throws.
 *
 * @param taskId - Task whose run ended. / 対象タスク
 * @param phase - Phase the run executed from. / 実行した段階
 * @param client - Database client; the shared one when omitted. / DB クライアント
 */
export async function breakWallClockStreak(
  taskId: number,
  phase: string,
  client?: PrismaClient,
): Promise<void> {
  try {
    const prisma = client ?? ((await import('../../config')).prisma as unknown as PrismaClient);
    const [latest] = await readStreakRows(prisma, taskId);
    if (latest?.cause !== WALL_CLOCK_TIMEOUT_CAUSE) return;
    await prisma.workflowTransition.create({
      data: {
        taskId,
        fromStatus: phase,
        toStatus: phase,
        actor: 'system',
        cause: WALL_CLOCK_STREAK_RESET_CAUSE,
        metadata: JSON.stringify({ phase }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId, phase }, '[wall-clock-streak] could not cut the streak');
  }
}
