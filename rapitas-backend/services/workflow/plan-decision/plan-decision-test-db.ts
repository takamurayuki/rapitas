/**
 * plan-decision-test-db
 *
 * In-memory stand-in for the Prisma surface the plan-decision gate and its
 * callers touch. Test support only — production code never imports it.
 */

/** One stored WorkflowTransition row. */
export interface FakeTransition {
  id: number;
  taskId: number;
  cause: string;
  actor: string;
  fromStatus: string | null;
  toStatus: string;
  metadata: string;
  createdAt: Date;
}

type CauseFilter = string | { in: string[] } | undefined;
type Where = { taskId?: number; cause?: CauseFilter; toStatus?: string };

/** Decision section used by the fixtures. */
export const DECISION_DESCRIPTION = [
  '背景: 掃除が二重に走る。',
  '',
  '## 決定事項',
  '- runner が CAS で **claim** してから `掃除` を実行する',
  '',
  '## 注意',
  '- 保護パスは変更しない',
].join('\n');

/** Text inside DECISION_DESCRIPTION a counterexample can quote. */
export const DECISION_QUOTE = 'runner が CAS で claim してから 掃除 を実行する';

/** Mutable state shared by a test and the fake client. */
export function createFakeDb() {
  const state = {
    task: {} as Record<string, unknown>,
    plan: null as string | null,
    /** Question bodies saved inside the pause transaction, oldest first. */
    questions: [] as string[],
    userSettings: null as Record<string, unknown> | null,
    transitions: [] as FakeTransition[],
    queueItems: [] as { status: string }[],
    activityLogs: 0,
  };
  let nextId = 1;

  function reset(): void {
    state.task = {
      id: 1,
      title: 'cleanup',
      description: DECISION_DESCRIPTION,
      autoApprovePlan: true,
      parentId: null,
      workflowStatus: 'plan_created',
      status: 'in-progress',
      createdAt: new Date(500),
      updatedAt: new Date(1000),
      themeId: null,
      forbiddenChangeOverride: false,
    };
    state.plan = null;
    state.questions = [];
    state.userSettings = null;
    state.transitions = [];
    state.queueItems = [];
    state.activityLogs = 0;
    nextId = 1;
  }

  function add(row: Partial<FakeTransition> & { cause: string }): FakeTransition {
    const id = nextId++;
    const full: FakeTransition = {
      id,
      taskId: 1,
      actor: 'system',
      fromStatus: null,
      toStatus: 'plan_created',
      metadata: '{}',
      createdAt: new Date(2000 + id),
      ...row,
    };
    state.transitions.push(full);
    return full;
  }

  function match(where: Where): FakeTransition[] {
    return state.transitions
      .filter((row) => {
        const cause = where.cause;
        if (where.taskId !== undefined && row.taskId !== where.taskId) return false;
        if (where.toStatus !== undefined && row.toStatus !== where.toStatus) return false;
        if (cause === undefined) return true;
        return typeof cause === 'string' ? row.cause === cause : cause.in.includes(row.cause);
      })
      .sort((a, b) => b.id - a.id);
  }

  function matchesTask(where: Record<string, unknown>): boolean {
    return Object.entries(where).every(([key, value]) => {
      const current = state.task[key];
      if (value instanceof Date) return (current as Date).getTime() === value.getTime();
      return current === value;
    });
  }

  const prisma = {
    task: {
      findUnique: async () => ({ ...state.task }),
      update: async (args: { data: Record<string, unknown> }) => {
        Object.assign(state.task, args.data);
        return { ...state.task };
      },
      updateMany: async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        if (!matchesTask(args.where)) return { count: 0 };
        Object.assign(state.task, args.data);
        return { count: 1 };
      },
    },
    userSettings: { findFirst: async () => state.userSettings },
    workflowFile: {
      findFirst: async () =>
        state.plan === null ? null : { content: state.plan, updatedAt: new Date(1500) },
      findUnique: async () => null,
      upsert: async (args: { create: { content: string } }) => {
        state.questions.push(args.create.content);
        return {};
      },
    },
    workflowFileVersion: { create: async () => ({}) },
    workflowTransition: {
      findFirst: async (args: { where: Where }) => match(args.where)[0] ?? null,
      findMany: async (args: { where: Where; orderBy?: unknown }) => match(args.where),
      create: async (args: { data: Record<string, unknown> }) =>
        add(args.data as Partial<FakeTransition> & { cause: string }),
    },
    workflowQueueItem: {
      updateMany: async (args: { where: { status: string }; data: { status: string } }) => {
        const hits = state.queueItems.filter((item) => item.status === args.where.status);
        for (const item of hits) item.status = args.data.status;
        return { count: hits.length };
      },
    },
    activityLog: {
      create: async () => {
        state.activityLogs++;
        return {};
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prisma),
  };

  reset();
  return { state, prisma, reset, add };
}
