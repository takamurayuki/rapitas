/**
 * execution/execute/manual-run-registry
 *
 * Which tasks are running on a repository right now, for the manual-execution
 * re-check (task 1594): AgentExecution rows plus the manual runs this process
 * accepted but has not given a row yet. Also serializes "judge then register".
 * Not responsible for judging overlaps.
 */
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { getTaskExecutionLockOwner } from '../../../../../services/agents/task-execution-lock';
import { normalizeWorkingDirectory } from '../../../../../services/workflow/auto-run/parallel/repository-peers';

/** Execution statuses that mean an agent may still change files. */
const LIVE_STATUSES = ['running', 'pending', 'waiting_for_input'];

const accepted = new Map<number, { owner: symbol; repoKey: string }>();
let queue: Promise<unknown> = Promise.resolve();

/**
 * Run admissions one at a time, so two overlapping runs cannot both pass.
 *
 * @param admit - The judge-and-register step / 判定して登録する処理
 * @returns Its result / その結果
 * @throws Whatever `admit` throws; the queue keeps going / admit の例外
 */
export function serializeManualAdmission<T>(admit: () => Promise<T>): Promise<T> {
  const next = queue.then(admit);
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Record an accepted manual run. The entry is valid only while `owner` still
 * holds the task's execution lock, so a finished or stopped run drops out.
 *
 * @param taskId - Task / タスクID
 * @param owner - Execution lock owner / 実行ロックの持ち主
 * @param workDir - Repository working directory / 作業ディレクトリ
 */
export function registerManualRun(taskId: number, owner: symbol, workDir: string): void {
  const repoKey = normalizeWorkingDirectory(workDir);
  if (repoKey) accepted.set(taskId, { owner, repoKey });
}

/**
 * Tasks running on the same repository, excluding `selfTaskId`.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param workDir - Repository of the candidate / 候補の作業ディレクトリ
 * @param selfTaskId - Candidate task / 候補タスク
 * @returns Task ids / タスクID
 * @throws {Error} When the execution rows cannot be read / 実行行の読み取り失敗時
 */
export async function listRunningTaskIds(
  prisma: PrismaClient,
  workDir: string,
  selfTaskId: number,
): Promise<number[]> {
  const key = normalizeWorkingDirectory(workDir);
  const ids = new Set<number>();
  for (const [taskId, run] of accepted) {
    if (getTaskExecutionLockOwner(taskId) !== run.owner) accepted.delete(taskId);
    else if (run.repoKey === key) ids.add(taskId);
  }
  const rows = await prisma.agentExecution.findMany({
    where: { status: { in: LIVE_STATUSES } },
    select: {
      session: {
        select: {
          config: {
            select: {
              taskId: true,
              task: { select: { theme: { select: { workingDirectory: true } } } },
            },
          },
        },
      },
    },
  });
  for (const row of rows) {
    const config = row.session?.config;
    if (!config) continue;
    if (normalizeWorkingDirectory(config.task?.theme?.workingDirectory) === key) {
      ids.add(config.taskId);
    }
  }
  ids.delete(selfTaskId);
  return [...ids];
}
