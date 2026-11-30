/**
 * file-split-fixture
 *
 * In-memory fakes shared by the file-count split tests (#1632). Mocks only
 * modules that existed before the change, so the same tests run against the
 * base commit. Importing this file installs the mocks.
 */
import { mock } from 'bun:test';

type Row = Record<string, unknown>;
export interface Transition {
  id: number;
  cause: string;
  fromStatus?: string;
  toStatus?: string;
  metadata: string;
  createdAt: Date;
}

const ROOT = '../../../../..';
export const TASK_ID = 1632;
export const CRITERIA = ['条件A', '条件B', '条件C'];

export const state = {
  task: {} as Row,
  transitions: [] as Transition[],
  files: {} as Record<string, string | null>,
  created: [] as Row[],
  criteriaWrites: [] as string[][],
  worktree: null as string | null,
  usable: true,
  base: 'abc' as string | null,
  diff: [] as unknown[],
  diffFails: false,
  sessionFails: false,
  createFails: null as string | null,
  casCount: null as number | null,
  calls: [] as string[],
  /** WorkflowModeConfig rows; empty means the built-in defaults. */
  modeRows: [] as Row[],
  createTaskFails: false,
  /** Runs when the worktree session is looked up (an interruption point). */
  beforeProbe: null as (() => void) | null,
  /** Interruption points and failures for the remaining interleavings. */
  onRead: null as ((type: string) => void) | null,
  onTaskRead: null as ((args: unknown) => void) | null,
  writeFails: null as string | null,
  notifyFails: false,
  createTaskFailAt: null as number | null,
};

export function resetState(): void {
  Object.assign(state, {
    task: {
      id: TASK_ID,
      title: '大きいタスク',
      description: '説明',
      acceptanceCriteria: JSON.stringify(CRITERIA),
      workflowStatus: 'plan_created',
      status: 'in-progress',
      workflowMode: 'standard',
      forbiddenChangeOverride: false,
      autoCreatedFromBacklog: false,
      agentGenerated: false,
      themeId: 1,
      updatedAt: new Date(1),
      theme: { isDevelopment: true, defaultBranch: 'develop' },
    },
    transitions: [],
    files: {},
    created: [],
    criteriaWrites: [],
    worktree: null,
    usable: true,
    base: 'abc',
    diff: [],
    diffFails: false,
    sessionFails: false,
    createFails: null,
    casCount: null,
    calls: [],
    modeRows: [],
    createTaskFails: false,
    beforeProbe: null,
    onRead: null,
    onTaskRead: null,
    writeFails: null,
    notifyFails: false,
    createTaskFailAt: null,
  });
}

/** Store one mode's includePlan as the settings page would. */
export const setIncludePlan = (mode: string, includePlan: boolean): void => {
  state.modeRows = state.modeRows.filter((r) => r.mode !== mode);
  state.modeRows.push({
    id: state.modeRows.length + 1,
    mode,
    stepDefinitions: JSON.stringify({ phases: { includePlan, autoVerify: false } }),
    complexityMin: 0,
    complexityMax: 100,
    isEnabled: true,
  });
};

export const addTransition = (t: Partial<Transition> & { cause: string }): void => {
  const id = state.transitions.length + 1;
  state.transitions.push({ id, metadata: '{}', createdAt: new Date(), ...t });
};

export const metaOf = (cause: string): Row[] =>
  state.transitions.filter((t) => t.cause === cause).map((t) => JSON.parse(t.metadata) as Row);

type Where = Record<string, unknown> & { cause?: string | { in: string[] } };
const hits = (t: Transition, w: Where): boolean => {
  const cause = w.cause;
  const gte = (w.createdAt as { gte?: Date } | undefined)?.gte;
  return (
    (cause === undefined ||
      (typeof cause === 'string' ? t.cause === cause : cause.in.includes(t.cause))) &&
    (w.toStatus === undefined || t.toStatus === w.toStatus) &&
    (w.fromStatus === undefined || t.fromStatus === w.fromStatus) &&
    (!gte || t.createdAt.getTime() >= gte.getTime())
  );
};

const matches = (where: Row) =>
  Object.entries(where).every(([k, v]) => {
    if (k === 'id') return v === TASK_ID;
    if (v instanceof Date) return (state.task[k] as Date).getTime() === v.getTime();
    return state.task[k] === v;
  });

const taskDelegate = {
  findUnique: async (args?: unknown) => {
    state.onTaskRead?.(args);
    return { ...state.task };
  },
  // Split markers find the follow-ups filed before, as the real query does.
  findFirst: async (args?: { where?: { description?: { contains?: string } } }) => {
    const marker = args?.where?.description?.contains;
    return marker
      ? (state.created.find((t) => String(t.description).includes(marker)) ?? null)
      : null;
  },
  update: async (args: { where: { id: number }; data: Row }) => {
    if (args.where.id === TASK_ID) {
      if (args.where && !matches(args.where as unknown as Row)) {
        throw Object.assign(new Error('not found'), { code: 'P2025' });
      }
      state.task = { ...state.task, ...args.data };
    }
    return { ...state.task };
  },
  updateMany: async (args: { where: Row; data: Row }) => {
    if (state.casCount === 0 && 'workflowStatus' in args.where) return { count: 0 };
    if (!matches(args.where)) return { count: 0 };
    state.task = { ...state.task, ...args.data };
    return { count: 1 };
  },
};

const prisma = {
  task: taskDelegate,
  workflowTransition: {
    findFirst: async (args: { where: Where }) =>
      [...state.transitions].reverse().find((t) => hits(t, args.where)) ?? null,
    findMany: async (args: { where: Where }) =>
      state.transitions.filter((t) => hits(t, args.where)),
    create: async (args: { data: Transition }) => {
      if (state.createFails === args.data.cause) throw new Error('write failed');
      state.calls.push(`record:${args.data.cause}`);
      addTransition({ ...args.data, id: undefined, createdAt: new Date() });
      return {};
    },
  },
  workflowQueueItem: { updateMany: async () => ({ count: 0 }) },
  workflowModeConfig: {
    findMany: async () => state.modeRows.map((r) => ({ ...r })),
    createMany: async () => ({ count: 0 }),
  },
  workflowFile: { findFirst: async () => null },
  agentSession: {
    findFirst: async () => {
      state.beforeProbe?.();
      if (state.sessionFails) throw new Error('db down');
      return state.worktree ? { worktreePath: state.worktree } : null;
    },
  },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    const snapshot = { task: { ...state.task }, length: state.transitions.length };
    try {
      return await fn(prisma);
    } catch (err) {
      state.task = snapshot.task;
      state.transitions.length = snapshot.length;
      throw err;
    }
  },
};

const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
const logger = { createLogger: () => noop, logger: noop, getBackendLogFilePath: () => '' };
const config = { prisma, ensureDatabaseConnection: async () => undefined, ...logger };
mock.module(`${ROOT}/config`, () => config);
mock.module(`${ROOT}/config/database`, () => config);
mock.module(`${ROOT}/config/logger`, () => logger);
mock.module('../../../transition-recorder', () => ({
  recordTransition: async (t: Row & { cause: string; metadata?: Row }) => {
    addTransition({ ...t, metadata: JSON.stringify(t.metadata ?? {}) } as Transition);
  },
}));
mock.module('../../../workflow-file-utils', () => ({
  readWorkflowFile: async (_id: number, type: string) => {
    state.onRead?.(type);
    return state.files[type] ?? null;
  },
  writeWorkflowFile: async (_id: number, type: string, content: string) => {
    if (state.writeFails === type) throw new Error('file write failed');
    state.files[type] = content;
    return content;
  },
  archiveWorkflowFile: async (_id: number, type: string) => {
    state.calls.push(`archive:${type}`);
    state.files[type] = null;
    return true;
  },
  sliceFromReportHeading: (text: string) => text,
  extractMarkdownFromOutput: (text: string) => text,
  looksLikeAgentLog: () => false,
}));
mock.module('../../../workflow-redispatch', () => ({ scheduleWorkflowRedispatch: () => {} }));
mock.module(`${ROOT}/services/communication/notification-service`, () => ({
  notifyIntakeQuestionPending: async () => {
    if (state.notifyFails) throw new Error('notify failed');
  },
  createNotification: async () => undefined,
}));
mock.module(`${ROOT}/services/task/task-mutations`, () => ({
  createTask: async (_db: unknown, input: Row) => {
    if (state.createTaskFails || state.createTaskFailAt === state.created.length) {
      throw new Error('create failed');
    }
    state.calls.push('createTask');
    const filed = { id: 200 + state.created.length, ...input };
    state.created.push(filed);
    return filed;
  },
}));
mock.module(`${ROOT}/services/task/task-dependencies`, () => ({
  setPrerequisites: async () => ({ ok: true }),
}));
mock.module(`${ROOT}/services/task/task-criteria-write`, () => ({
  JURY_RESULT_DISCARDED_HALT_REASON: 'jury_result_discarded',
  criteriaFreezeReason: () => null,
  writeTaskCriteria: async (
    _db: unknown,
    input: { taskId: number; next: { acceptanceCriteria: string[] } },
  ) => {
    state.criteriaWrites.push(input.next.acceptanceCriteria);
    if (input.taskId === TASK_ID) {
      state.task.acceptanceCriteria = JSON.stringify(input.next.acceptanceCriteria);
    }
    return { ok: true };
  },
}));
mock.module(`${ROOT}/services/agents/orchestrator/git-operations/core/diff-structured`, () => ({
  resolveBaseRef: async () => state.base,
  getDiff: async () => {
    if (state.diffFails) throw new Error('git failed');
    return state.diff;
  },
}));
mock.module(`${ROOT}/services/agents/orchestrator/git-operations/worktree/worktree-usable`, () => ({
  canReuseWorktree: () => state.usable,
}));

/** `count` product files of one subsystem. */
export const filesIn = (subsystem: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `rapitas-backend/services/${subsystem}/f${i}.ts`);

export const planWith = (files: string[]): string =>
  '# 計画\n\n```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: [], externalHosts: [] }) +
  '\n```\n';

export const researchWith = (fit: Row): string =>
  '# 調査\n\n```json task-fit\n' + JSON.stringify(fit) + '\n```\n';
