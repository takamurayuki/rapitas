/**
 * preparation-timeout-halt
 *
 * Halts a task whose verify phase overran its preparation twice in a row, so it
 * cannot be queued again forever (task 1860). Keeps the count on WorkflowTransition,
 * writes Task.haltReason and notifies. Not responsible for detecting an overrun
 * (verify-phase-clock, workflow-stage-timing) or for settling the queue item.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:preparation-timeout-halt');

/** Task.haltReason written on the second overrun in a row. */
export const PREPARATION_HALT_REASON = 'repeated_preparation_timeout';
const TIMEOUT_CAUSE = 'preparation_timeout';
const STREAK_RESET_CAUSE = 'preparation_streak_reset';
const HALTED_CAUSE = 'preparation_repeat_halted';
/** NOTE: mirrors HALT_RELEASED_CAUSE in halt-release.ts; not imported to avoid a cycle. */
const HALT_RELEASED_CAUSE = 'halt_released';
const THRESHOLD = 2;
const VERIFY_PHASE = 'in_progress';
/** The whole-preparation limit, and the context stage that measures the worktree. */
const COUNTED_STAGES = new Set(['preparation', 'context']);

/** A notification to raise when the task is halted. */
export interface PreparationHaltNotice {
  taskId: number;
  themeId: number | null;
  stage: string;
  timeouts: number;
}

/** Collaborators, injectable for tests. */
export interface PreparationHaltDeps {
  prisma?: PrismaClient;
  notify?: (notice: PreparationHaltNotice) => Promise<void>;
}

/** The task columns the conditional write depends on (halt columns are newer than the client). */
interface HaltTaskModel {
  findUnique: (args: { where: { id: number }; select: Record<string, true> }) => Promise<{
    themeId: number | null;
    workflowStatus: string | null;
    haltReason: string | null;
    updatedAt: Date;
  } | null>;
  updateMany: (args: {
    where: { id: number; haltReason: null; workflowStatus: string | null; updatedAt: Date };
    data: { haltReason: string; haltedAt: Date; resumeCondition: string };
  }) => Promise<{ count: number }>;
}

async function defaultPrisma(): Promise<PrismaClient> {
  return (await import('../../config')).prisma as unknown as PrismaClient;
}

async function defaultNotify(notice: PreparationHaltNotice): Promise<void> {
  const [{ notifyOnce, taskLabel }, { buildNotificationI18n }] = await Promise.all([
    import('./auto-run/auto-run-notifications-shared'),
    import('../communication/notification-i18n'),
  ]);
  const label = await taskLabel(notice.taskId);
  const message =
    `タスク #${notice.taskId}「${label}」の検証の準備（${notice.stage}）が` +
    `${notice.timeouts}回続けて上限を超えたため、停止しました。` +
    `テストの実行時間か環境を直してから、停止の解除で再開してください。`;
  await notifyOnce({
    type: 'auto_run_task_skipped',
    dedupVariant: 'preparation_repeat',
    themeId: notice.themeId,
    taskId: notice.taskId,
    title: '自動実行: 検証の準備が続けて上限を超えたため停止しました',
    message,
    i18n: buildNotificationI18n('auto_run_task_skipped', { taskLabel: label, reason: message }),
  });
}

/** Overrun and boundary rows of the task, newest first. */
async function readStreakRows(prisma: PrismaClient, taskId: number) {
  return prisma.workflowTransition.findMany({
    where: {
      taskId,
      OR: [
        { cause: { in: [TIMEOUT_CAUSE, STREAK_RESET_CAUSE, HALT_RELEASED_CAUSE] } },
        { cause: { startsWith: 'phase_completed:' } },
      ],
    },
    orderBy: { id: 'desc' },
    take: THRESHOLD,
    select: { cause: true },
  });
}

function record(prisma: PrismaClient, taskId: number, cause: string, metadata: object) {
  return prisma.workflowTransition.create({
    data: {
      taskId,
      fromStatus: VERIFY_PHASE,
      toStatus: VERIFY_PHASE,
      actor: 'system',
      cause,
      metadata: JSON.stringify({ phase: VERIFY_PHASE, ...metadata }),
    },
  });
}

/**
 * Record an overrun and halt the task when it is the second in a row. The halt is a
 * conditional write: a release or a phase advance after the read wins. Fails OPEN:
 * any error returns `halted: false` so the caller queues the item again.
 *
 * @param input - Task, phase and the stage that overran. / タスク・段階・超過した準備段階
 * @param deps - Test overrides. / テスト用差し替え
 * @returns Whether the task was halted (the caller must not re-queue). / 停止したか
 */
export async function handlePreparationTimeout(
  input: { taskId: number; phase: string; stage: string; elapsedMs: number },
  deps: PreparationHaltDeps = {},
): Promise<{ halted: boolean }> {
  const { taskId, phase, stage, elapsedMs } = input;
  if (phase !== VERIFY_PHASE || !COUNTED_STAGES.has(stage)) return { halted: false };
  try {
    const prisma = deps.prisma ?? (await defaultPrisma());
    await record(prisma, taskId, TIMEOUT_CAUSE, { stage, elapsedMs });
    const taskModel = prisma.task as unknown as HaltTaskModel;
    const task = await taskModel.findUnique({
      where: { id: taskId },
      select: { themeId: true, workflowStatus: true, haltReason: true, updatedAt: true },
    });
    const rows = await readStreakRows(prisma, taskId);
    const boundary = rows.findIndex((row) => row.cause !== TIMEOUT_CAUSE);
    const count = boundary === -1 ? rows.length : boundary;
    if (count < THRESHOLD || !task) return { halted: false };
    if (task.haltReason || task.workflowStatus !== phase) return { halted: false };

    const written = await taskModel.updateMany({
      where: {
        id: taskId,
        haltReason: null,
        workflowStatus: task.workflowStatus,
        updatedAt: task.updatedAt,
      },
      data: {
        haltReason: PREPARATION_HALT_REASON,
        haltedAt: new Date(),
        resumeCondition: JSON.stringify({
          kind: 'new_hypothesis',
          description: `検証の準備（${stage}）の上限超過が${count}回続いた。原因を直した理由を添えて解除する`,
        }),
      },
    });
    if (written.count === 0) return { halted: false };
    await record(prisma, taskId, HALTED_CAUSE, { stage, timeouts: count }).catch((err: unknown) =>
      log.warn({ err, taskId }, '[preparation-halt] halt record failed'),
    );
    await (deps.notify ?? defaultNotify)({
      taskId,
      themeId: task.themeId,
      stage,
      timeouts: count,
    }).catch((err: unknown) => log.warn({ err, taskId }, '[preparation-halt] notify failed'));
    log.warn({ taskId, stage, timeouts: count }, '[preparation-halt] halted after overruns');
    return { halted: true };
  } catch (err) {
    log.warn({ err, taskId, stage }, '[preparation-halt] check failed — queueing again');
    return { halted: false };
  }
}

/**
 * End the streak because the verifier started. Writes a row only when an overrun is
 * still open. Never throws.
 *
 * @param taskId - Task whose preparation succeeded. / 準備が終わったタスク
 * @param client - Database client; the shared one when omitted. / DB クライアント
 */
export async function breakPreparationStreak(taskId: number, client?: PrismaClient): Promise<void> {
  try {
    const prisma = client ?? (await defaultPrisma());
    const [latest] = await readStreakRows(prisma, taskId);
    if (latest?.cause !== TIMEOUT_CAUSE) return;
    await record(prisma, taskId, STREAK_RESET_CAUSE, {});
  } catch (err) {
    log.warn({ err, taskId }, '[preparation-halt] could not cut the streak');
  }
}
