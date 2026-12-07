/**
 * executing-active-time
 *
 * Sums the finished run time of the tasks shown as executing. Not responsible
 * for deciding which tasks are executing.
 */
import { prisma } from '../../../config';
import { taskExecutionFilter } from '../../../services/workflow/auto-run/task-execution-sessions';

/**
 * Cumulative finished active time per executing task (task #560). The FE timer
 * renders this as a base offset + the live elapsed of the current row, so a new
 * phase (= new execution row) no longer resets the display to 0. Scoped to the
 * executing tasks only and 3 fields per row to keep the 5s-polled endpoint cheap.
 *
 * @param taskIds - Executing tasks / 実行中のタスク
 * @returns Finished milliseconds per task id / タスクごとの完了済み実働ms
 * @throws Propagates a failed read. / 読み取り失敗は伝播する
 */
export async function sumFinishedActiveMsByTask(taskIds: number[]): Promise<Map<number, number>> {
  const activeMsByTask = new Map<number, number>();
  // NOTE: Session ids first — the relation filter scanned AgentExecution every 5 s.
  const ofTasks = await taskExecutionFilter(prisma, taskIds);
  if (!ofTasks) return activeMsByTask;
  const finishedRows = await prisma.agentExecution.findMany({
    where: { ...ofTasks, startedAt: { not: null }, completedAt: { not: null } },
    select: {
      startedAt: true,
      completedAt: true,
      session: { select: { config: { select: { taskId: true } } } },
    },
  });
  for (const row of finishedRows) {
    const tid = row.session.config.taskId;
    if (typeof tid !== 'number' || !row.startedAt || !row.completedAt) continue;
    const ms = row.completedAt.getTime() - row.startedAt.getTime();
    if (ms > 0) activeMsByTask.set(tid, (activeMsByTask.get(tid) ?? 0) + ms);
  }
  return activeMsByTask;
}
