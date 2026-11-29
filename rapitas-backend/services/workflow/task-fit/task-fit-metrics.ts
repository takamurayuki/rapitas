/**
 * task-fit-metrics
 *
 * Whether the task-fit gate helps (#1573): repair bounces of the tasks it
 * stopped against the ones it did not, split by planned size because stopped
 * tasks are the larger ones. Read-only. Run from rapitas-backend with
 * `bun services/workflow/task-fit/task-fit-metrics.ts`. It reads the database
 * the backend's RAPITAS_DB_PROVIDER / DATABASE_URL point at.
 */

// Same two causes as task-measurement.ts's repairBounces.
const REPAIR_CAUSES = ['verify_repair', 'ci_repair'];
const JUDGED_CAUSE = 'task_fit_judged';
const SMALL_FILE_LIMIT = 12;

/** The slice of Prisma this reads — injectable for tests. */
export interface TaskFitMetricsDb {
  workflowTransition: {
    findMany(args: {
      where: { cause: { in: string[] } };
      orderBy: { createdAt: 'asc' };
      select: { taskId: true; cause: true; metadata: true };
    }): Promise<{ taskId: number; cause: string | null; metadata: string | null }[]>;
  };
}

/** One group of tasks with the same result and size band. */
export interface TaskFitGroup {
  result: string;
  size: '<=12' | '>=13' | 'unknown';
  tasks: number;
  bounces: number;
  average: number;
}

function judgement(metadata: string | null): { result: string; size: TaskFitGroup['size'] } {
  let meta: { result?: unknown; plannedFileCount?: unknown } = {};
  try {
    meta = JSON.parse(metadata ?? '{}') ?? {};
  } catch {
    // A broken record counts as unjudged rather than dropping the task.
  }
  const count = meta.plannedFileCount;
  return {
    result: typeof meta.result === 'string' ? meta.result : 'unjudged',
    size: typeof count !== 'number' ? 'unknown' : count <= SMALL_FILE_LIMIT ? '<=12' : '>=13',
  };
}

/**
 * Repair bounces per judgement group. Each task counts once, by its latest
 * judgement.
 *
 * @param db - Prisma client / Prismaクライアント
 * @returns Groups ordered by result and size / 群ごとの集計
 */
export async function summarizeTaskFit(db: TaskFitMetricsDb): Promise<TaskFitGroup[]> {
  const rows = await db.workflowTransition.findMany({
    where: { cause: { in: [JUDGED_CAUSE, ...REPAIR_CAUSES] } },
    orderBy: { createdAt: 'asc' },
    select: { taskId: true, cause: true, metadata: true },
  });
  const latest = new Map<number, ReturnType<typeof judgement>>();
  const bounces = new Map<number, number>();
  for (const row of rows) {
    if (row.cause === JUDGED_CAUSE) latest.set(row.taskId, judgement(row.metadata));
    else bounces.set(row.taskId, (bounces.get(row.taskId) ?? 0) + 1);
  }
  const groups = new Map<string, TaskFitGroup>();
  for (const [taskId, { result, size }] of latest) {
    const key = `${result}|${size}`;
    const group = groups.get(key) ?? { result, size, tasks: 0, bounces: 0, average: 0 };
    group.tasks += 1;
    group.bounces += bounces.get(taskId) ?? 0;
    group.average = group.bounces / group.tasks;
    groups.set(key, group);
  }
  return [...groups.keys()].sort().map((k) => groups.get(k) as TaskFitGroup);
}

if (import.meta.main) {
  const { prisma } = await import('../../../config');
  const groups = await summarizeTaskFit(prisma as unknown as TaskFitMetricsDb);
  process.stdout.write(`${JSON.stringify(groups, null, 2)}
`);
  await prisma.$disconnect();
}
