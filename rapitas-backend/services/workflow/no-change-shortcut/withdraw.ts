/**
 * no-change-shortcut/withdraw
 *
 * The one way out of the shortcut for anything but "confirmed" (task 2023): back
 * to research_done with a withdrawal row (never a repair or failure row), then
 * the server's plan.md and the rejected verify.md are archived. Not responsible
 * for deciding when to withdraw.
 */
import type { Prisma } from '../../../generated/prisma-postgres';
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import {
  NO_CHANGE_SHORTCUT_STARTED_CAUSE,
  NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE,
  readMetadata,
  readShortcutState,
} from './state';

const log = createLogger('workflow:no-change-shortcut');

type Tx = Pick<Prisma.TransactionClient, 'task' | 'workflowTransition'>;

/** Stages a running shortcut can be taken back from. */
const WITHDRAWABLE = [
  'research_done',
  'plan_created',
  'plan_approved',
  'in_progress',
  'verify_done',
];

/**
 * Write the withdrawal inside the caller's transaction. A `draft` task keeps its
 * status (it was reset); a completed one is never touched.
 *
 * @param tx - Transaction / トランザクション
 * @param p.trigger - Why, for later counting / 取り下げの理由
 * @returns False when no marker is in force or the task moved on / 書かなければ false
 */
export async function withdrawShortcutInTx(
  tx: Tx,
  p: { taskId: number; trigger: string },
): Promise<boolean> {
  const state = await readShortcutState(tx, p.taskId);
  if (!state) return false;
  const task = await tx.task.findUnique({
    where: { id: p.taskId },
    select: { status: true, workflowStatus: true, updatedAt: true },
  });
  if (!task) return false;
  const from = task.workflowStatus ?? 'draft';
  const reset = WITHDRAWABLE.includes(from);
  if (!reset && from !== 'draft') return false;
  if (reset) {
    const stopped = task.status === 'blocked' || task.status === 'todo';
    const moved = await tx.task.updateMany({
      where: { id: p.taskId, workflowStatus: from, updatedAt: task.updatedAt },
      data: {
        workflowStatus: 'research_done',
        ...(stopped ? { status: 'in-progress' } : {}),
        updatedAt: new Date(Math.max(Date.now(), task.updatedAt.getTime() + 1)),
      },
    });
    if (moved.count !== 1) return false;
  }
  await tx.workflowTransition.create({
    data: {
      taskId: p.taskId,
      fromStatus: from,
      toStatus: reset ? 'research_done' : from,
      actor: 'system',
      cause: NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE,
      phase: 'verify',
      metadata: JSON.stringify({
        researchSha256: state.researchSha256,
        trigger: p.trigger,
        filesArchived: false,
      }),
    },
  });
  return true;
}

/** Archive the server's plan (same version only) and the verify.md saved since the start. */
async function archiveShortcutFiles(taskId: number): Promise<void> {
  const newest = (cause: string) =>
    prisma.workflowTransition.findFirst({
      where: { taskId, cause },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, createdAt: true, metadata: true },
    });
  const withdrawn = await newest(NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE);
  const started = await newest(NO_CHANGE_SHORTCUT_STARTED_CAUSE);
  if (!withdrawn || !started || withdrawn.id < started.id) return;
  const metadata = readMetadata(withdrawn.metadata);
  if (metadata.filesArchived === true) return;
  const serverPlan = readMetadata(started.metadata).serverPlanSha256;
  const { archiveWorkflowFileInTransaction } = await import('../workflow-file-utils');
  await prisma.$transaction(async (tx) => {
    const files = await tx.workflowFile.findMany({
      where: { taskId, fileType: { in: ['plan', 'verify'] } },
      select: { fileType: true, content: true, sha256: true, updatedAt: true },
    });
    for (const file of files) {
      const ours =
        file.fileType === 'plan'
          ? file.sha256 === serverPlan
          : file.updatedAt.getTime() >= started.createdAt.getTime();
      if (ours) {
        const type = file.fileType as 'plan' | 'verify';
        await archiveWorkflowFileInTransaction(tx, taskId, type, file);
      }
    }
    await tx.workflowTransition.update({
      where: { id: withdrawn.id },
      data: { metadata: JSON.stringify({ ...metadata, filesArchived: true }) },
    });
  });
}

/** Re-queue the task for its planner, the same admission a repair bounce uses. */
async function resumeRunner(taskId: number): Promise<void> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, updatedAt: true },
  });
  if (task?.workflowStatus !== 'research_done') return;
  const { taskExecutionFilter } = await import('../auto-run/task-execution-sessions');
  const { NOT_REVIEW_COST_ROW } = await import('../../agents/review-cost-rows');
  const ofTask = await taskExecutionFilter(prisma, taskId);
  const execution = ofTask
    ? await prisma.agentExecution.findFirst({
        where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      })
    : null;
  const { ensureRunnerResumes } = await import('../verify-self-repair-resume');
  await ensureRunnerResumes(taskId, {
    updatedAt: task.updatedAt,
    workflowStatus: 'research_done',
    executionId: execution?.id ?? null,
  });
}

/**
 * The work after the withdrawal committed. Never throws: the next preflight
 * redoes an unfinished archive.
 *
 * @param taskId - Task / タスクID
 * @param options.resume - False when a preflight is already running the task / preflight 内なら false
 */
export async function finishWithdraw(
  taskId: number,
  options: { resume: boolean } = { resume: true },
): Promise<void> {
  try {
    await archiveShortcutFiles(taskId);
    if (options.resume) await resumeRunner(taskId);
  } catch (err) {
    log.warn({ err, taskId }, '[no-change-shortcut] withdrawal follow-up failed');
  }
}

/**
 * Withdraw a marker in force and finish the follow-up.
 *
 * @param taskId - Task / タスクID
 * @param trigger - Why / 取り下げの理由
 * @param options.resume - Whether to re-queue the task / 再投入するか
 * @returns True when this call withdrew it / 取り下げたら true
 * @throws Propagates a failed write. / 書き込み失敗は伝播
 */
export async function withdrawShortcut(
  taskId: number,
  trigger: string,
  options: { resume: boolean } = { resume: true },
): Promise<boolean> {
  if (!(await readShortcutState(prisma, taskId))) return false;
  const done = await prisma.$transaction((tx) => withdrawShortcutInTx(tx, { taskId, trigger }));
  if (done) await finishWithdraw(taskId, options);
  return done;
}

/**
 * `unreadable` / `held`: whether this was a shortcut could not be established. Neither may be
 * read as `not_shortcut`, which would spend a retry on the shortcut's own failure.
 */
export type FailedRunVerdict = 'withdrawn' | 'not_shortcut' | 'unreadable' | 'held';

/** Free re-queues per item while unreadable; a lasting fault then holds the item. */
const MAX_UNREADABLE_REQUEUES = 3;
// In memory on purpose: the database is what cannot be read here.
const unreadableRequeues = new Map<number, number>();

/**
 * For a phase that failed, timed out or threw while the shortcut was running.
 *
 * @param taskId - Task / タスクID
 * @param phase - workflowStatus the phase ran from / 実行元の状態
 * @param since - Item start; a withdrawal made during that run also counts / 項目の開始時刻
 * @param itemId - Queue item, bounding the unreadable re-queues / 読めない再投入の上限の単位
 * @returns Whether the failure is the shortcut's, is not, or cannot be told / 判定
 */
export async function withdrawAfterFailedRun(
  taskId: number,
  phase: string,
  since: Date | string | null | undefined,
  itemId: number,
): Promise<FailedRunVerdict> {
  // 'research_done' too: the advance that enters the shortcut also runs the verifier, so the
  // runner still holds the status it claimed before entry.
  if (!['research_done', 'in_progress', 'verify_done'].includes(phase)) return 'not_shortcut';
  try {
    const verdict = await judgeFailedRun(taskId, since);
    unreadableRequeues.delete(itemId);
    return verdict;
  } catch (err) {
    log.warn({ err, taskId }, '[no-change-shortcut] failed-run withdrawal failed');
    const spent = unreadableRequeues.get(itemId) ?? 0;
    if (spent >= MAX_UNREADABLE_REQUEUES) {
      unreadableRequeues.delete(itemId);
      return 'held';
    }
    unreadableRequeues.set(itemId, spent + 1);
    return 'unreadable';
  }
}

async function judgeFailedRun(
  taskId: number,
  since: Date | string | null | undefined,
): Promise<FailedRunVerdict> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { workflowStatus: true, haltReason: true },
  });
  // A question or a review hold has its own owner.
  if (!task || task.workflowStatus === 'awaiting_question') return 'not_shortcut';
  if (task.haltReason === 'awaiting_review_decision') return 'not_shortcut';
  if (await withdrawShortcut(taskId, 'run_failed')) return 'withdrawn';
  // The verdict already withdrew it during this run (a rejected verify.md).
  if (!since || task.workflowStatus !== 'research_done') return 'not_shortcut';
  const row = await prisma.workflowTransition.findFirst({
    where: {
      taskId,
      cause: NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE,
      createdAt: { gte: new Date(since) },
    },
    select: { cause: true },
  });
  return row?.cause === NO_CHANGE_SHORTCUT_WITHDRAWN_CAUSE ? 'withdrawn' : 'not_shortcut';
}

/**
 * The runner's failure handling for a phase inside the shortcut: the item goes
 * back to the queue with no retry and no timeout streak counted. When unreadable
 * it keeps its phase, and the next preflight settles the marker. Past the bound the
 * item is `cancelled` (auto-run does not count that as a failure and queues the task
 * again), which stops the tight loop without judging the task.
 *
 * @param queue - Ownership-guarded queue / 所有を確かめるキュー
 * @param item - Running item / 実行中の項目
 * @param phase - workflowStatus the phase ran from / 実行元の状態
 * @param onRequeued - Called when the item was re-queued / 再投入できたときの通知
 * @param onHeld - Called when the item was held / 保留にしたときの通知
 * @returns True when the failure was settled here / ここで処理したら true
 */
export async function requeueShortcutFailure(
  queue: {
    updateStatus(
      id: number,
      status: 'queued' | 'cancelled',
      extra: { currentPhase: string; errorMessage?: string },
    ): Promise<boolean>;
  },
  item: { id: number; taskId: number; startedAt?: Date | string | null },
  phase: string,
  onRequeued: () => void,
  onHeld: () => void,
): Promise<boolean> {
  const verdict = await withdrawAfterFailedRun(item.taskId, phase, item.startedAt, item.id);
  if (verdict === 'not_shortcut') return false;
  if (verdict === 'held') {
    const errorMessage = 'No-change shortcut state unreadable - held without spending a retry';
    const extra = { currentPhase: phase, errorMessage };
    if (await queue.updateStatus(item.id, 'cancelled', extra)) onHeld();
    return true;
  }
  const currentPhase = verdict === 'withdrawn' ? 'research_done' : phase;
  if (await queue.updateStatus(item.id, 'queued', { currentPhase })) onRequeued();
  return true;
}
