/**
 * wall-clock-repeat-halt
 *
 * Halts a task whose agent run for the SAME phase timed out twice in a row, instead
 * of letting the queue retry a third time (task 1715). Writes Task.haltReason and the
 * reason record, and notifies. Not responsible for recognizing or counting timeouts
 * (wall-clock-streak), stopping a halted task's next start (workflow-runner-halt-guard)
 * or releasing the halt (halt-release).
 *
 * Why: task 1693's verifier timed out at ~28 minutes four times in two hours
 * while holding a slot, because its acceptance criterion could never finish in
 * time. A repeat with the same input does not change the outcome.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { maskDeviationText } from './plan-deviation/deviation-mask';
import { isWallClockTimeoutError, recordTimeoutAndCount } from './wall-clock-streak';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';

export { isWallClockTimeoutError, WALL_CLOCK_TIMEOUT_CAUSE } from './wall-clock-streak';

const log = createLogger('workflow:wall-clock-repeat-halt');

/** Task.haltReason written when the same phase timed out twice in a row. */
export const WALL_CLOCK_REPEAT_HALT_REASON = 'repeated_wall_clock_timeout';
/** Transition cause recorded when the repeat halts the task. */
export const WALL_CLOCK_REPEAT_HALTED_CAUSE = 'wall_clock_repeat_halted';
/** Consecutive timeouts of one phase that halt the task. */
export const WALL_CLOCK_REPEAT_THRESHOLD = 2;
/** Longest tail of the last output kept in the record and notification. */
const OUTPUT_TAIL_CHARS = 500;

/** What the runner knows about the failed run. */
export interface WallClockFailureInput {
  taskId: number;
  /** The phase (workflowStatus) the run executed from. / 実行した段階 */
  phase: string;
  /** The failure message of the advance result. / 失敗メッセージ */
  error: string | null | undefined;
  /** Elapsed time, used when the latest execution cannot be read. / 代替の所要時間 */
  durationMs?: number | null;
  /** Output tail, used when the latest execution cannot be read. / 代替の出力末尾 */
  outputTail?: string | null;
}

/** Elapsed time and output of the run that just ended. */
export interface LatestRun {
  durationMs: number | null;
  outputTail: string | null;
}

/** A notification to raise when the task is halted. */
export interface WallClockHaltNotice {
  taskId: number;
  themeId: number | null;
  phase: string;
  timeouts: number;
  durationsMs: Array<number | null>;
  outputTail: string;
}

/** Collaborators, injectable for tests. */
export interface WallClockHaltDeps {
  prisma?: PrismaClient;
  notify?: (notice: WallClockHaltNotice) => Promise<void>;
  now?: () => Date;
  readLatestRun?: (taskId: number, prisma: PrismaClient) => Promise<LatestRun | null>;
}

/** The task columns the conditional write depends on (halt columns are newer than the client). */
interface HaltTaskRow {
  themeId: number | null;
  workflowStatus: string | null;
  haltReason: string | null;
  updatedAt: Date;
}

interface HaltTaskModel {
  findUnique: (args: {
    where: { id: number };
    select: Record<keyof HaltTaskRow, true>;
  }) => Promise<HaltTaskRow | null>;
  updateMany: (args: {
    where: { id: number; haltReason: null; workflowStatus: string | null; updatedAt: Date };
    data: { haltReason: string; haltedAt: Date; resumeCondition: string };
  }) => Promise<{ count: number }>;
}

async function defaultPrisma(): Promise<PrismaClient> {
  const { prisma } = await import('../../config');
  return prisma as unknown as PrismaClient;
}

async function defaultReadLatestRun(
  taskId: number,
  prisma: PrismaClient,
): Promise<LatestRun | null> {
  // NOTE: the queue item's startedAt spans several phases, so the execution row is preferred.
  const ofTask = await taskExecutionFilter(prisma, taskId);
  if (!ofTask) return null;
  const row = await prisma.agentExecution.findFirst({
    where: { ...ofTask, ...NOT_REVIEW_COST_ROW },
    orderBy: { createdAt: 'desc' },
    select: { startedAt: true, completedAt: true, output: true },
  });
  if (!row) return null;
  const end = row.completedAt ?? new Date();
  return {
    durationMs: row.startedAt ? Math.max(0, end.getTime() - row.startedAt.getTime()) : null,
    outputTail: row.output || null,
  };
}

async function defaultNotify(notice: WallClockHaltNotice): Promise<void> {
  const [{ notifyOnce, taskLabel }, { buildNotificationI18n }] = await Promise.all([
    import('./auto-run/auto-run-notifications-shared'),
    import('../communication/notification-i18n'),
  ]);
  const label = await taskLabel(notice.taskId);
  const minutes = notice.durationsMs.map((ms) =>
    ms == null ? '不明' : `${Math.round(ms / 60000)}分`,
  );
  const message =
    `タスク #${notice.taskId}「${label}」の「${notice.phase}」段階で、担当の実行が` +
    `${notice.timeouts}回続けて時間切れになったため、3回目を走らせずに停止しました（各回: ${minutes.join('、')}）。` +
    `完了条件か環境を直してから、停止の解除で再開してください。最後の出力の末尾: ${notice.outputTail || '（なし）'}`;
  await notifyOnce({
    type: 'auto_run_task_skipped',
    dedupVariant: 'wall_clock_repeat',
    themeId: notice.themeId,
    taskId: notice.taskId,
    title: '自動実行: 同じ段階で時間切れが続いたため停止しました',
    message,
    i18n: buildNotificationI18n('auto_run_task_skipped', { taskLabel: label, reason: message }),
  });
}

/**
 * Record a timeout and halt the task when it is the second in a row for the same
 * phase. The halt is a conditional write: a release or a phase advance that lands
 * after the read wins. Fails OPEN: any error returns `halted: false` so the caller
 * falls back to the ordinary retry.
 *
 * @param input - The failed run / 失敗した実行
 * @param deps - Test overrides / テスト用差し替え
 * @returns Whether the task was halted (the caller must not re-queue) / 停止したか
 */
export async function handleWallClockTimeoutFailure(
  input: WallClockFailureInput,
  deps: WallClockHaltDeps = {},
): Promise<{ halted: boolean }> {
  if (!isWallClockTimeoutError(input.error)) return { halted: false };
  const { taskId, phase } = input;
  try {
    const prisma = deps.prisma ?? (await defaultPrisma());
    const latest = await (deps.readLatestRun ?? defaultReadLatestRun)(taskId, prisma).catch(
      (err: unknown) => {
        log.debug({ err, taskId }, '[wall-clock-halt] latest run unreadable');
        return null;
      },
    );
    // Masked before the cut, so a secret straddling the boundary is not half-kept.
    const tail = maskDeviationText(
      latest?.outputTail ?? input.outputTail ?? input.error ?? '',
    ).slice(-OUTPUT_TAIL_CHARS);
    const durationMs = latest?.durationMs ?? input.durationMs ?? null;
    const record = { phase, durationMs, outputTail: tail };

    const taskModel = prisma.task as unknown as HaltTaskModel;
    const {
      count,
      durationsMs,
      state: task,
    } = await recordTimeoutAndCount(prisma, taskId, record, () =>
      taskModel.findUnique({
        where: { id: taskId },
        select: { themeId: true, workflowStatus: true, haltReason: true, updatedAt: true },
      }),
    );
    if (count < WALL_CLOCK_REPEAT_THRESHOLD || !task) return { halted: false };
    if (task.haltReason || (task.workflowStatus || 'draft') !== phase) return { halted: false };

    const written = await taskModel.updateMany({
      where: {
        id: taskId,
        haltReason: null,
        workflowStatus: task.workflowStatus,
        updatedAt: task.updatedAt,
      },
      data: {
        haltReason: WALL_CLOCK_REPEAT_HALT_REASON,
        haltedAt: (deps.now ?? (() => new Date()))(),
        resumeCondition: JSON.stringify({
          kind: 'new_hypothesis',
          description: `「${phase}」段階の時間切れが${count}回続いた。完了条件か環境を直した理由を添えて解除する`,
        }),
      },
    });
    if (written.count === 0) return { halted: false };

    await prisma.workflowTransition
      .create({
        data: {
          taskId,
          fromStatus: phase,
          toStatus: phase,
          actor: 'system',
          cause: WALL_CLOCK_REPEAT_HALTED_CAUSE,
          metadata: JSON.stringify({ phase, timeouts: count, durationsMs, outputTail: tail }),
        },
      })
      .catch((err: unknown) => log.warn({ err, taskId }, '[wall-clock-halt] halt record failed'));
    await (deps.notify ?? defaultNotify)({
      taskId,
      themeId: task.themeId,
      phase,
      timeouts: count,
      durationsMs,
      outputTail: tail,
    }).catch((err: unknown) => log.warn({ err, taskId }, '[wall-clock-halt] notify failed'));
    log.warn(
      { taskId, phase, timeouts: count },
      '[wall-clock-halt] halted after repeated timeouts',
    );
    return { halted: true };
  } catch (err) {
    log.warn({ err, taskId, phase }, '[wall-clock-halt] check failed — falling back to retry');
    return { halted: false };
  }
}
