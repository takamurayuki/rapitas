/**
 * In-memory stand-in for the slice of Prisma that the cancelled-question tests touch:
 * tasks, the live workflow files and their archived versions.
 */
export interface FakeTask {
  id: number;
  status: string;
  workflowStatus: string | null;
}

type FileKey = { where: { taskId_fileType: { taskId: number; fileType: string } } };
const keyOf = (a: FileKey) =>
  `${a.where.taskId_fileType.taskId}:${a.where.taskId_fileType.fileType}`;

export function fakeQuestionDb(tasks: FakeTask[], withQuestion: number[] = []) {
  const files = new Map<string, { content: string; sha256: string; sizeBytes: number }>();
  for (const id of withQuestion) {
    files.set(`${id}:question`, { content: 'Q?', sha256: 'h', sizeBytes: 2 });
  }
  const versions: { taskId: number; fileType: string }[] = [];
  const db = {
    task: {
      updateMany: async (args: {
        where: { id: number; status: string; workflowStatus: string };
        data: { workflowStatus: null };
      }) => {
        const hit = tasks.filter(
          (t) =>
            t.id === args.where.id &&
            t.status === args.where.status &&
            t.workflowStatus === args.where.workflowStatus,
        );
        for (const t of hit) t.workflowStatus = args.data.workflowStatus;
        return { count: hit.length };
      },
      findMany: async (args: { where: { status: string; workflowStatus: string } }) =>
        tasks
          .filter(
            (t) => t.status === args.where.status && t.workflowStatus === args.where.workflowStatus,
          )
          .map((t) => ({ id: t.id })),
      update: async (args: { where: { id: number }; data: { status?: string } }) => {
        const t = tasks.find((x) => x.id === args.where.id);
        if (t && args.data.status) t.status = args.data.status;
        return t;
      },
    },
    workflowFile: {
      findUnique: async (args: FileKey) => files.get(keyOf(args)) ?? null,
      delete: async (args: FileKey) => {
        files.delete(keyOf(args));
      },
    },
    workflowFileVersion: {
      create: async (args: { data: { taskId: number; fileType: string } }) => {
        versions.push(args.data);
      },
    },
    themeAutoRun: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    $transaction: async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(db) : Promise.all(arg as []),
  };
  return { db, files, versions };
}
