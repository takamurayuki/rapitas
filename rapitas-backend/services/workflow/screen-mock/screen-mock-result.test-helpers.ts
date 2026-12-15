/**
 * screen-mock-result.test-helpers
 *
 * In-memory stand-in for the Prisma models the result question (#1919) touches:
 * workflowTransition, task and agentSession. Implements only the filters those modules
 * use. Test support only — never imported by product code.
 */

type Row = {
  id: number;
  taskId: number;
  fromStatus: string;
  toStatus: string;
  actor: string;
  cause: string;
  metadata: string;
  createdAt: Date;
};

/** Build a fresh fake database. */
export function createResultDb(options: { chosenMock?: boolean } = {}) {
  const rows: Row[] = [];
  let nextId = 1;
  const state = {
    task: { id: 1919, title: '画面を変える', workflowStatus: 'verify_done', updatedAt: new Date() },
    worktreePath: null as string | null,
  };
  const causeMatches = (filter: unknown, cause: string) =>
    typeof filter === 'string'
      ? filter === cause
      : Array.isArray((filter as { in?: string[] } | undefined)?.in)
        ? (filter as { in: string[] }).in.includes(cause)
        : true;
  const select = (where: { cause?: unknown; toStatus?: string }) =>
    rows
      .filter((r) => causeMatches(where.cause, r.cause))
      .filter((r) => !where.toStatus || r.toStatus === where.toStatus)
      .sort((a, b) => b.id - a.id);
  const prisma = {
    workflowTransition: {
      findFirst: async (a: { where: { cause?: unknown; toStatus?: string } }) =>
        select(a.where)[0] ?? null,
      count: async (a: { where: { cause?: unknown } }) => select(a.where).length,
      create: async (a: { data: Omit<Row, 'id' | 'createdAt'> }) => {
        rows.push({ ...a.data, id: nextId++, createdAt: new Date() });
        return {};
      },
    },
    task: {
      findUnique: async () => state.task,
      updateMany: async (a: {
        where: { workflowStatus?: string };
        data: Partial<typeof state.task>;
      }) => {
        if (a.where.workflowStatus && state.task.workflowStatus !== a.where.workflowStatus)
          return { count: 0 };
        Object.assign(state.task, a.data);
        return { count: 1 };
      },
    },
    agentSession: {
      findFirst: async () => (state.worktreePath ? { worktreePath: state.worktreePath } : null),
    },
  };
  if (options.chosenMock !== false) {
    rows.push({
      id: nextId++,
      taskId: 1919,
      fromStatus: 'awaiting_question',
      toStatus: 'research_done',
      actor: 'user',
      cause: 'screen_mock_chosen',
      metadata: JSON.stringify({
        round: 1,
        mockId: 'mock-1',
        summary: '一覧を上に寄せる案',
        html: '<!doctype html><p>mock</p>',
      }),
      createdAt: new Date(),
    });
  }
  return { prisma, rows, state };
}

/** The question metadata the pause row carries, as the dispatch passes it to the answer. */
export const resultPauseMeta = (round = 1) => ({
  previousStatus: 'plan_approved',
  kind: 'execution_continuation',
  round,
  questionId: `screen-result-r${round}`,
});

/** One answer's selections. */
export const pick = (key: string, round = 1) => [
  { questionId: `screen-result-r${round}`, selectedKey: key },
];
