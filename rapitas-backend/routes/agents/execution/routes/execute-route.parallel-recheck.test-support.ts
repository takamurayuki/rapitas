/**
 * execute-route.parallel-recheck.test-support
 *
 * In-memory world and module mocks for the manual-execution re-check tests
 * (task 1594). The re-check gate, the pair rules and the route run unchanged;
 * only the DB, the launch and the unrelated services are faked. Test-only.
 * It must be imported before the route.
 */
import { mock } from 'bun:test';
import { Elysia } from 'elysia';

const noop = () => {};
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
  logger: { info: noop, warn: noop, error: noop, debug: noop },
}));

type Row = {
  id: number;
  taskId: number;
  cause: string;
  createdAt: Date;
  metadata: string;
};

/** One fake task; every task shares theme 1 unless `themeId` says otherwise. */
export interface FakeTask {
  workflowStatus?: string;
  workflowMode?: string;
  themeId?: number | null;
  plan?: string;
  research?: string;
}

/** Mutable state shared by the mocks. */
export const world = {
  tasks: {} as Record<number, FakeTask>,
  transitions: [] as Row[],
  /** Tasks holding a slot of theme 1: head first. */
  slot: [] as number[],
  slotReadFails: false,
  /** Tasks with a live AgentExecution, with their theme's working directory. */
  running: [] as Array<{ taskId: number; dir: string }>,
  runningReadFails: false,
  markReadFails: false,
  setupFails: false,
  researchReadFailures: 0,
  researchReads: 0,
  realRoles: false,
  /** Runs while the passed row is being written. */
  onPassedWrite: () => {},
};

/** Reset to an empty world. */
export function resetWorld(): void {
  Object.assign(world, {
    tasks: {},
    transitions: [],
    slot: [],
    slotReadFails: false,
    running: [],
    runningReadFails: false,
    markReadFails: false,
    setupFails: false,
    researchReadFailures: 0,
    researchReads: 0,
    realRoles: false,
    onPassedWrite: () => {},
  });
  executeTask.mockClear();
  executeSetup.mockClear();
}

/** A plan.md naming the files. */
export const plan = (...files: string[]) => files.map((f) => `- \`${f}\``).join('\n');

/** Add an unconsumed re-check mark. */
export function mark(taskId: number, at = 1_000): void {
  world.transitions.push({
    id: world.transitions.length + 1,
    taskId,
    cause: 'parallel_recheck_pending',
    createdAt: new Date(at),
    metadata: '{}',
  });
}

/** Rows of one cause written for a task. */
export const rowsOf = (taskId: number, cause: string) =>
  world.transitions.filter((r) => r.taskId === taskId && r.cause === cause);

type Where = { taskId: number; cause?: string | { in: string[] } };

function matching(where: Where): Row[] {
  return world.transitions
    .filter((r) => r.taskId === where.taskId)
    .filter((r) =>
      typeof where.cause === 'string'
        ? r.cause === where.cause
        : where.cause
          ? where.cause.in.includes(r.cause)
          : true,
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);
}

const taskRow = (id: number) => {
  const t = world.tasks[id] ?? {};
  const themeId = t.themeId === undefined ? 1 : t.themeId;
  return {
    id,
    title: 'recheck test',
    description: 'd',
    status: 'todo',
    workflowStatus: t.workflowStatus ?? 'plan_approved',
    workflowMode: t.workflowMode ?? 'standard',
    complexityScore: 40,
    workflowModeOverride: null,
    themeId,
    parentId: null,
    startedAt: null,
    developerModeConfig: null,
    theme: { isDevelopment: true, workingDirectory: '/repo', defaultBranch: 'develop' },
  };
};

const fileOf = (taskId: number, fileType: string) => {
  const t = world.tasks[taskId] ?? {};
  return fileType === 'plan' ? t.plan : fileType === 'research' ? t.research : undefined;
};

const prisma = {
  task: {
    findUnique: async (a: { where: { id: number } }) => taskRow(a.where.id),
    findMany: async () => [],
    update: async () => ({}),
    updateMany: async () => ({ count: 1 }),
  },
  taskDependency: { findFirst: async () => null },
  workflowTransition: {
    create: async (a: { data: Omit<Row, 'id' | 'createdAt'> }) => {
      if (a.data.cause === 'parallel_recheck_passed') queueMicrotask(world.onPassedWrite);
      world.transitions.push({
        ...a.data,
        id: world.transitions.length + 1,
        createdAt: new Date(),
      });
      return {};
    },
    findMany: async (a: { where: Where }) => {
      if (world.markReadFails) throw new Error('read failed');
      return matching(a.where).slice(0, 1);
    },
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
  },
  workflowFile: {
    findFirst: async (a: { where: { taskId: number; fileType: string } }) =>
      fileOf(a.where.taskId, a.where.fileType) ? { id: 1, updatedAt: new Date(0) } : null,
    findUnique: async (a: { where: { taskId_fileType: { taskId: number; fileType: string } } }) => {
      const { taskId, fileType } = a.where.taskId_fileType;
      if (fileType === 'research') {
        world.researchReads++;
        if (world.researchReadFailures-- > 0) throw new Error('調査成果物の読取障害');
      }
      const content = fileOf(taskId, fileType);
      return content ? { content } : null;
    },
  },
  themeAutoRun: {
    // Auto-run is stopping: manual execution is allowed, the slot is still held.
    findFirst: async (a: { select?: unknown }) => {
      // Only the running-set read (no `select`) fails; the route's own status check does not.
      if (world.slotReadFails && !a.select) throw new Error('read failed');
      const [head, ...rest] = world.slot;
      return {
        themeId: 1,
        status: 'stopping',
        enabled: true,
        currentTaskId: head ?? null,
        companionTasksJson: JSON.stringify(rest.map((taskId) => ({ taskId, since: 1 }))),
      };
    },
    findMany: async () => [],
  },
  agentExecution: {
    findMany: async () => {
      if (world.runningReadFails) throw new Error('read failed');
      return world.running.map((r) => ({
        session: {
          config: { taskId: r.taskId, task: { theme: { workingDirectory: r.dir } } },
        },
      }));
    },
  },
  workflowModeConfig: { findMany: async () => [], createMany: async () => ({ count: 0 }) },
  agentExecutionConfig: { updateMany: async () => ({ count: 0 }) },
  agentSession: { update: async () => ({}), findUnique: async () => null },
  userSettings: { findFirst: async () => null },
  workflowRoleConfig: { findMany: async () => [] },
  aIAgentConfig: { findUnique: async () => ({ agentType: 'codex' }) },
};
mock.module('../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../services/observability', () => ({ logCycleEvent: noop }));

/** The agent launch. */
export const executeTask = mock(async (..._args: unknown[]) => ({ success: true }));
mock.module('../../../../services/agents/agent-worker-manager', () => ({
  AgentWorkerManager: { getInstance: () => ({ executeTask }) },
}));
mock.module('../../../../services/workflow/workflow-disabled', () => ({
  resolveEffectiveWorkflowDisabled: async () => false,
}));
// NOTE: The lock is NOT released here, so a launched run stays "running".
mock.module('../shared/manual-execution-settlement', () => ({
  prepareManualExecution: async (id: number, owner: symbol, fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch (error) {
      const { releaseTaskExecutionLock } = await import('../shared/execution-lock');
      releaseTaskExecutionLock(id, owner);
      throw error;
    }
  },
  settleManualExecution: async () => undefined,
}));
/** Session / worktree creation. */
export const executeSetup = mock(async (..._args: unknown[]) => {
  if (world.setupFails) throw new Error('worktree failed');
  return {
    developerModeConfig: { id: 1 },
    session: { id: 77 },
    worktreePath: '/repo/.worktrees/t',
  };
});
mock.module('../shared/execute-setup', () => ({
  needsDisabledFastForward: () => false,
  executeSetup,
}));
mock.module('../../../../services/workflow/role-recommender', () => ({
  recommendAgentForRole: async () => null,
}));
mock.module('../../../../services/workflow/role-route-inputs', () => ({
  routeModelForRole: async () => ({ modelId: undefined, details: {} }),
}));
const { resolveAgentForTask: resolveRealRole } =
  await import('../../../../services/workflow/role-resolver');
mock.module('../../../../services/workflow/role-resolver', () => ({
  resolveAgentForTask: async (id: number) =>
    world.realRoles
      ? resolveRealRole(id)
      : { role: 'implementer', agentConfigId: null, modelId: null },
}));
mock.module('../shared/session-mode', () => ({
  tagSessionWorkflowRole: async () => true,
  readSessionMode: async () => undefined,
}));
mock.module('../shared/session-helpers', () => ({
  updateSessionStatusWithRetry: async () => undefined,
}));
mock.module('../../../../services/intake', () => ({
  ensureIntakeReady: async () => ({ status: 'ready' }),
}));

const { executeRoute } = await import('./execute-route');
const { releaseTaskExecutionLock, isTaskExecutionLocked } =
  await import('../shared/execution-lock');
export { isTaskExecutionLocked };

/** Release every lock a previous test left behind. */
export function releaseAll(...ids: number[]): void {
  for (const id of ids) releaseTaskExecutionLock(id);
}

let requests = 0;

/** POST /tasks/:id/execute; each request has its own rate-limit key. */
export async function post(taskId: number, body: Record<string, unknown> = {}) {
  const res = await new Elysia().use(executeRoute).handle(
    new Request(`http://localhost/tasks/${taskId}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `t${++requests}` },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}
