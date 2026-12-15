/**
 * report-body.test-helpers
 *
 * In-memory stand-in for the database, shared by the report-body test files so a
 * save through the real handler can be read back by the real consumers. Does not
 * call mock.module — each test file installs it.
 */
import { mock } from 'bun:test';

export interface FakeTask {
  id: number;
  title: string;
  description: string | null;
  workflowStatus: string;
  workflowMode: string;
  status: string;
  deliverable: string | null;
  parentId: number | null;
  themeId: null;
  theme: null;
  goals: string | null;
  acceptanceCriteria: string | null;
}

interface FileRow {
  id: number;
  taskId: number;
  fileType: string;
  content: string;
  sha256: string;
  sizeBytes: number;
  updatedAt: Date;
}

type FileKey = { taskId_fileType: { taskId: number; fileType: string } };

/** Everything the fake stores, plus switches that make a read fail. */
export const db = {
  tasks: new Map<number, FakeTask>(),
  files: new Map<string, FileRow>(),
  versions: [] as Array<{ taskId: number; fileType: string; content: string }>,
  statusWrites: [] as string[],
  failReportRead: false,
  failDeclarationRead: false,
};

/** Empty the fake between tests. */
export function resetDb(): void {
  db.tasks.clear();
  db.files.clear();
  db.versions.length = 0;
  db.statusWrites.length = 0;
  db.failReportRead = false;
  db.failDeclarationRead = false;
}

/**
 * Add a task row.
 *
 * @param id - Task id / タスクID
 * @param over - Columns to set / 上書きする列
 */
export function addTask(id: number, over: Partial<FakeTask> = {}): void {
  db.tasks.set(id, {
    id,
    title: `Task ${id}`,
    description: 'description',
    workflowStatus: 'in_progress',
    workflowMode: 'comprehensive',
    status: 'in-progress',
    deliverable: 'report',
    parentId: null,
    themeId: null,
    theme: null,
    goals: null,
    acceptanceCriteria: null,
    ...over,
  });
}

const keyOf = (taskId: number, fileType: string) => `${taskId}:${fileType}`;

/**
 * Read a stored artifact body.
 *
 * @param taskId - Task id / タスクID
 * @param fileType - Artifact type / 種別
 * @returns The content, or undefined / 本文
 */
export function storedContent(taskId: number, fileType: string): string | undefined {
  return db.files.get(keyOf(taskId, fileType))?.content;
}

const models: Record<string, Record<string, (args: never) => unknown>> = {
  task: {
    findUnique: (args: { where: { id: number }; select?: { deliverable?: boolean } }) => {
      if (args.select?.deliverable && db.failDeclarationRead) throw new Error('db down');
      const row = db.tasks.get(args.where.id);
      return row ? { ...row } : null;
    },
    update: (args: { where: { id: number }; data: { workflowStatus?: string } }) => {
      if (args.data.workflowStatus) db.statusWrites.push(args.data.workflowStatus);
      return {};
    },
  },
  workflowFile: {
    findUnique: (args: { where: FileKey }) => {
      const { taskId, fileType } = args.where.taskId_fileType;
      if (fileType === 'report' && db.failReportRead) throw new Error('db down');
      return db.files.get(keyOf(taskId, fileType)) ?? null;
    },
    findFirst: (args: { where: { taskId: number; fileType: string } }) =>
      db.files.get(keyOf(args.where.taskId, args.where.fileType)) ?? null,
    upsert: (args: { where: FileKey; create: Omit<FileRow, 'id' | 'updatedAt'> }) => {
      const { taskId, fileType } = args.where.taskId_fileType;
      db.files.set(keyOf(taskId, fileType), {
        ...args.create,
        id: db.files.size + 1,
        updatedAt: new Date('2026-12-09T00:00:00Z'),
      });
      return {};
    },
  },
  workflowFileVersion: {
    create: (args: { data: { taskId: number; fileType: string; content: string } }) => {
      db.versions.push(args.data);
      return {};
    },
  },
  aIAgentConfig: {
    findUnique: () => ({ id: 5, agentType: 'claude-code', name: 'Claude Code' }),
  },
};

function benign(method: string): unknown {
  if (method === 'findMany' || method === 'groupBy') return [];
  if (method === 'count') return 0;
  if (method === 'updateMany' || method === 'deleteMany') return { count: 0 };
  return null;
}

const prisma: unknown = new Proxy(
  {},
  {
    get: (_target, model: string) => {
      if (model === '$transaction') {
        return async (run: (tx: unknown) => Promise<unknown>) => run(prisma);
      }
      return new Proxy(
        {},
        {
          get: (_t, method: string) =>
            mock(async (args: never) => {
              const impl = models[model]?.[method];
              return impl ? impl(args) : benign(method);
            }),
        },
      );
    },
  },
);

/** Factory for `mock.module('<...>/config/database', ...)`. */
export const fakeDatabaseModule = () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
});
