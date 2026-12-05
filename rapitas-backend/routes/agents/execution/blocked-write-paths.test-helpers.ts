/**
 * blocked-write-paths.test-helpers
 *
 * In-memory stand-in for the tables the blocking paths touch. Its `$transaction` discards the
 * task and transition changes when the callback throws, like the real one.
 */

type Fields = Record<string, unknown>;

/** A written WorkflowTransition row with its metadata parsed. */
export interface HoldRow {
  taskId: number;
  cause: string;
  phase: string;
  actor: string;
  metadata: Fields;
}

/**
 * Build the fake client and the controls the tests use.
 *
 * @returns Fake prisma, recorded writes and failure switches / 偽のDBと記録・失敗の指定
 */
export function createBlockingDb() {
  const state = {
    task: {} as Fields,
    rows: [] as Fields[],
    sessionUpdates: [] as Fields[],
    planExists: false,
    rowCreateFails: false,
  };

  const reset = (workflowStatus: string | null = 'in_progress') => {
    state.task = {
      id: 1,
      status: 'in-progress',
      workflowStatus,
      updatedAt: new Date('2026-11-30T00:00:00Z'),
    };
    state.rows = [];
    state.sessionUpdates = [];
    state.planExists = false;
    state.rowCreateFails = false;
  };
  reset();

  const prisma = {
    $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      const task = { ...state.task };
      const rows = [...state.rows];
      try {
        return await fn(prisma);
      } catch (err) {
        state.task = task;
        state.rows = rows;
        throw err;
      }
    },
    task: {
      findUnique: async () => ({ ...state.task }),
      update: async ({ data }: { data: Fields }) => {
        state.task = { ...state.task, ...data };
        return { ...state.task };
      },
      updateMany: async () => ({ count: 0 }),
    },
    workflowTransition: {
      findFirst: async () => null,
      create: async ({ data }: { data: Fields }) => {
        if (state.rowCreateFails) throw new Error('insert failed');
        state.rows.push(data);
        return data;
      },
    },
    workflowFile: { findFirst: async () => (state.planExists ? { id: 1 } : null) },
    agentSession: {
      findUnique: async () => null,
      update: async ({ data }: { data: Fields }) => {
        state.sessionUpdates.push(data);
        return data;
      },
    },
    agentExecution: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
    aIAgentConfig: { findUnique: async () => ({ agentType: 'claude-code' }) },
  };

  const holdRows = (): HoldRow[] =>
    state.rows.map((row) => ({
      ...(row as unknown as HoldRow),
      metadata: JSON.parse(row.metadata as string) as Fields,
    }));

  return { prisma, state, reset, holdRows };
}
