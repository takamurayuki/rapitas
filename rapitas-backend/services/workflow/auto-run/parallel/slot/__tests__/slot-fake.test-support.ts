/**
 * slot-fake.test-support
 *
 * In-memory world for the task-1574 slot-gate tests: one enabled theme (head
 * 10, companion 20), queue items, transitions, plans and running implementers.
 * The real pair judge runs unchanged. Test-only.
 */
import type { RecheckGateDeps } from '../../recheck/recheck-gate';

export const plan = (...files: string[]) => files.map((f) => `- \`${f}\``).join('\n');

interface Item {
  id: number;
  taskId: number;
  themeId: number | null;
  status: string;
}

interface Row {
  id: number;
  taskId: number;
  cause: string;
  createdAt: Date;
  metadata: string;
}

type Where = { taskId: number; cause?: string | { in: string[] }; createdAt?: { gte: Date } };

/** Build the world, its fake Prisma client and the gate deps over it. */
export function makeSlotWorld() {
  const transitions: Row[] = [];
  const w = {
    clock: 10_000,
    themeId: {} as Record<number, number | null>,
    parentId: {} as Record<number, number>,
    workflowStatus: {} as Record<number, string>,
    run: null as null | {
      enabled: boolean;
      status: string;
      currentTaskId: number | null;
      companionTasksJson: string | null;
    },
    items: [
      { id: 1, taskId: 10, themeId: 1, status: 'running' },
      { id: 2, taskId: 20, themeId: 1, status: 'running' },
    ] as Item[],
    plans: { 10: plan('src/alpha/a.ts'), 20: plan('src/beta/b.ts') } as Record<
      number,
      string | null
    >,
    implementing: [] as number[],
    enqueued: [] as unknown[],
    synced: [] as number[],
    fail: { task: false, themeRun: false, item: false, executions: false },
    prisma: undefined as unknown,
    deps: {} as Partial<RecheckGateDeps>,
    setRun(head: number, companions: number[] = [], status = 'running') {
      w.run = {
        enabled: true,
        status,
        currentTaskId: head,
        companionTasksJson: companions.length
          ? JSON.stringify(companions.map((taskId, i) => ({ taskId, since: i + 1 })))
          : null,
      };
    },
    markPending(taskId: number) {
      transitions.push({
        id: transitions.length + 1,
        taskId,
        cause: 'parallel_recheck_pending',
        createdAt: new Date(w.clock),
        metadata: '{}',
      });
    },
    rows(taskId: number, cause: string): Array<Record<string, unknown>> {
      return transitions
        .filter((t) => t.taskId === taskId && t.cause === cause)
        .map((t) => JSON.parse(t.metadata) as Record<string, unknown>);
    },
  };
  w.setRun(10, [20]);

  const boom = (flag: boolean) => {
    if (flag) throw new Error('read failed');
  };
  const matching = (where: Where) =>
    transitions
      .filter((t) => t.taskId === where.taskId)
      .filter((t) =>
        typeof where.cause === 'string'
          ? t.cause === where.cause
          : !where.cause || where.cause.in.includes(t.cause),
      )
      .filter((t) => !where.createdAt || t.createdAt >= where.createdAt.gte)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);

  w.prisma = {
    task: {
      findUnique: async (a: { where: { id: number } }) => {
        boom(w.fail.task);
        const id = a.where.id;
        return {
          id,
          themeId: id in w.themeId ? w.themeId[id] : 1,
          parentId: w.parentId[id] ?? null,
          description: null,
          workflowStatus: w.workflowStatus[id] ?? 'plan_approved',
          workflowMode: 'standard',
        };
      },
      findMany: async () => [],
    },
    taskDependency: { findFirst: async () => null },
    themeAutoRun: {
      findFirst: async () => {
        boom(w.fail.themeRun);
        return w.run ? { themeId: 1, ...w.run } : null;
      },
    },
    workflowQueueItem: {
      findFirst: async (a: { where: { taskId: number; status: string | { in: string[] } } }) => {
        boom(w.fail.item);
        const s = a.where.status;
        return (
          w.items.find(
            (i) =>
              i.taskId === a.where.taskId &&
              (typeof s === 'string' ? i.status === s : s.in.includes(i.status)),
          ) ?? null
        );
      },
      updateMany: async (a: { where: { id: number }; data: Partial<Item> }) => {
        for (const i of w.items) if (i.id === a.where.id) Object.assign(i, a.data);
        return { count: 1 };
      },
    },
    agentExecution: {
      findMany: async (a: { where: { session: { config: { taskId: { in: number[] } } } } }) => {
        boom(w.fail.executions);
        return w.implementing
          .filter((id) => a.where.session.config.taskId.in.includes(id))
          .map((taskId) => ({ session: { config: { taskId } } }));
      },
    },
    workflowTransition: {
      create: async (a: { data: Omit<Row, 'id' | 'createdAt'> }) => {
        transitions.push({
          ...a.data,
          id: transitions.length + 1,
          createdAt: new Date(w.clock),
        });
        return {};
      },
      findMany: async (a: { where: Where }) => matching(a.where).slice(0, 1),
      findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    },
  };

  w.deps = {
    getPrisma: async () => w.prisma,
    readActiveSet: async () => ({
      headTaskId: w.run?.currentTaskId ?? null,
      companions: JSON.parse(w.run?.companionTasksJson ?? '[]'),
      raw: w.run?.companionTasksJson ?? null,
      readable: true,
    }),
    loadPeers: async () => [],
    readMode: async () => 'standard',
    readArtifact: async (taskId) => w.plans[taskId] ?? null,
    now: () => w.clock,
    enqueue: async (item) => {
      w.enqueued.push(item);
      w.items.push({ id: 99, taskId: item.taskId, themeId: item.themeId, status: 'queued' });
    },
    syncApproval: async (taskId) => {
      w.synced.push(taskId);
    },
  };
  return w;
}
