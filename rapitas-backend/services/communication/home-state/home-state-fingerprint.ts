/**
 * HomeStateFingerprint
 *
 * Hashes the values the Home screen displays, so a change can be announced
 * without sending the data. Not responsible for when to read or whom to tell
 * (home-state-watcher). Timestamps such as updatedAt/heartbeatAt are left out
 * on purpose: they move constantly and would make every read a "change".
 */
import { createHash } from 'node:crypto';
import { selectExecutingRows, type ExecutingRowLike } from './executing-tasks-filter';

/** While a restart wait is on, the pending-update count is refreshed this often. */
const RESTART_WAIT_BUCKET_MS = 30_000;

/** One hash per topic a client can watch. */
export interface HomeStateFingerprint {
  tasks: string;
  executions: string;
}

type FindMany = { findMany: (args: object) => Promise<unknown[]> };

/** The slice of the database client the fingerprint reads. */
export interface HomeStateDb {
  themeAutoRun: FindMany;
  task: FindMany;
  workflowQueueItem: FindMany;
  workflowTransition: {
    aggregate: (args: { _max: { id: true } }) => Promise<{ _max: { id: number | null } }>;
  };
  agentExecution: FindMany;
}

/** Everything the fingerprint is computed from. */
export interface HomeStateSources {
  db: HomeStateDb;
  getActiveExecutionIds: () => Promise<number[]>;
  isRestartWait: () => boolean;
  now: () => Date;
}

type LiveRow = ExecutingRowLike & { id: number; question: string | null };

const hash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

async function readTasks(sources: HomeStateSources): Promise<string> {
  const { db } = sources;
  const themes = await db.themeAutoRun.findMany({
    select: {
      themeId: true,
      enabled: true,
      status: true,
      order: true,
      currentTaskId: true,
      companionTasksJson: true,
      processedCount: true,
      lastError: true,
      startedAt: true,
    },
    orderBy: { id: 'asc' },
  });
  const tasks = await db.task.findMany({
    where: { status: { not: 'done' } },
    select: {
      id: true,
      themeId: true,
      parentId: true,
      title: true,
      status: true,
      workflowStatus: true,
      workflowMode: true,
      haltReason: true,
      autoRunExcluded: true,
      workflowDisabled: true,
    },
    orderBy: { id: 'asc' },
  });
  const queue = await db.workflowQueueItem.findMany({
    where: { status: { in: ['queued', 'running', 'waiting_approval'] } },
    select: { id: true, taskId: true, status: true, currentPhase: true },
    orderBy: { id: 'asc' },
  });
  const transition = await db.workflowTransition.aggregate({ _max: { id: true } });
  const restartWait = sources.isRestartWait()
    ? Math.floor(sources.now().getTime() / RESTART_WAIT_BUCKET_MS)
    : null;
  return hash([themes, tasks, queue, transition._max.id, restartWait]);
}

async function readExecutions(sources: HomeStateSources): Promise<string> {
  const { db } = sources;
  const live = (await db.agentExecution.findMany({
    where: { status: { in: ['running', 'waiting_for_input'] } },
    select: {
      id: true,
      status: true,
      heartbeatAt: true,
      question: true,
      session: { select: { status: true } },
    },
    orderBy: { id: 'asc' },
  })) as LiveRow[];
  // Visibility is part of the value: a heartbeat going stale writes nothing,
  // yet the row drops off the executing list.
  const visible = new Set(selectExecutingRows(live, sources.now()).map((row) => row.id));
  const interrupted = await db.agentExecution.findMany({
    where: { status: 'interrupted' },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  // Registration can lag behind the row turning `running`.
  const active = [...(await sources.getActiveExecutionIds())].sort((a, b) => a - b);
  return hash([
    live.map((row) => [row.id, row.status, visible.has(row.id), row.question != null]),
    interrupted,
    active,
  ]);
}

/**
 * Compute the current fingerprint.
 *
 * @param sources - Database slice and runtime probes / DBと実行状態の参照元
 * @returns One hash per topic / 話題ごとのハッシュ
 * @throws {Error} When a read fails / 読み取りに失敗した場合
 */
export async function readHomeStateFingerprint(
  sources: HomeStateSources,
): Promise<HomeStateFingerprint> {
  return { tasks: await readTasks(sources), executions: await readExecutions(sources) };
}
