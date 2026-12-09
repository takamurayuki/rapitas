/**
 * plan-declaration-files.routes.test-helpers
 *
 * In-memory task, plan and question plus the module mocks the declaration-files
 * route tests share. Import it before loading the route. Test support only.
 */
import { mock } from 'bun:test';
import { WorkflowFileVersionConflictError } from '../../services/workflow/workflow-files/write-errors';

export const PLANNED = 'rapitas-backend/services/workflow/example/planned.ts';

/** A plan whose declaration lists the given files. */
export const planWith = (files: string[]) =>
  '# plan\n\n```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: ['bun'], externalHosts: [] }) +
  '\n```\n';

interface Row {
  id: number;
  cause: string;
  toStatus: string;
  fromStatus: string | null;
  metadata: string;
}

/** The state one test arranges and then inspects. */
export const store = {
  workflowStatus: 'awaiting_question' as string,
  updatedAt: new Date(0),
  plan: null as string | null,
  planVersion: 1,
  question: '' as string,
  pauses: [] as Row[],
  transitions: [] as { cause: string; toStatus: string; metadata: Record<string, unknown> }[],
  /** Runs between the plan read and its write. */
  afterPlanRead: null as (() => void) | null,
  failNextResume: false,
  failPlanRead: false,
};

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
export const warn = mock((_fields: unknown, _message?: string) => {});
const logger = { ...noop, warn };

export const writePlan = mock(
  async (
    _taskId: number,
    fileType: string,
    content: string,
    expected?: { sha256: string },
  ): Promise<string> => {
    if (fileType !== 'plan') {
      store.question = content;
      return content;
    }
    if (expected && expected.sha256 !== String(store.planVersion)) {
      throw new WorkflowFileVersionConflictError(1, 'plan');
    }
    store.plan = content;
    store.planVersion++;
    return content;
  },
);

const task = {
  findUnique: async () => ({ workflowStatus: store.workflowStatus, haltReason: null }),
  update: async ({ data }: { data: { workflowStatus?: string } }) => {
    if (data.workflowStatus) store.workflowStatus = data.workflowStatus;
    return {};
  },
  updateMany: async ({ where }: { where: { workflowStatus?: string } }) => ({
    count: !where.workflowStatus || where.workflowStatus === store.workflowStatus ? 1 : 0,
  }),
};

const prisma = {
  task,
  workflowFile: {
    findUnique: async () => {
      if (store.failPlanRead) throw new Error('database is locked');
      if (store.plan === null) return null;
      const row = {
        id: 9,
        content: store.plan,
        sha256: String(store.planVersion),
        updatedAt: store.updatedAt,
      };
      store.afterPlanRead?.();
      return row;
    },
  },
  workflowTransition: {
    findFirst: async ({ where }: { where: { cause?: { not: string } } }) =>
      [...store.pauses].reverse().find((r) => r.cause !== where.cause?.not) ?? null,
  },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    if (store.failNextResume) {
      store.failNextResume = false;
      throw new Error('database is locked');
    }
    const staged: { cause: string; toStatus: string; metadata: string }[] = [];
    await fn({
      task,
      workflowTransition: {
        create: async ({ data }: { data: (typeof staged)[number] }) => staged.push(data),
      },
    });
    for (const row of staged) {
      store.transitions.push({ ...row, metadata: JSON.parse(row.metadata) });
    }
  },
};

mock.module('../../config', () => ({ prisma, createLogger: () => logger, logger }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../services/workflow/transition-recorder', () => ({
  recordTransition: async (row: (typeof store.transitions)[number]) => {
    store.transitions.push(row);
  },
}));
mock.module('../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: async (_taskId: number, fileType: string) =>
    fileType === 'plan' ? store.plan : store.question,
  writeWorkflowFile: writePlan,
  archiveWorkflowFile: async () => true,
}));
mock.module('../../services/task/task-resolver', () => ({
  resolveTaskWorkflowState: async (taskId: number) =>
    taskId === 404 ? null : { id: taskId, workflowStatus: store.workflowStatus },
  resolveTaskThemeId: async () => ({ themeId: 3 }),
}));
mock.module('../../services/workflow/publication-cancellation-guard', () => ({
  isLatestExecutionCancelled: async () => false,
}));
mock.module('../../services/workflow/delegated-answer-theme-gate', () => ({
  assertThemeRunningInTx: async () => {},
}));
mock.module('./handlers/workflow-handlers-resume-dispatch', () => ({
  applyQuestionAnswerByKind: async () => ({}),
}));
export const releaseHalt = mock(async () => false);
mock.module('../../services/workflow/halt-release', () => ({
  releaseHaltOnHumanAnswer: releaseHalt,
}));
export const reconcile = mock(async (_taskId: number, _reason: string) => {});
mock.module('./handlers/workflow-handlers-resume-decision-hold', () => ({
  reconcileDecisionsAfterAnswer: reconcile,
  redispatchHeldByDecision: async () => false,
}));

export const enqueue = mock(async (_item: { taskId: number }) => {});
mock.module('../../services/workflow/workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ enqueue }) },
}));
mock.module('../../services/workflow/workflow-direct-slot', () => ({
  startWithDirectSlotIfPaused: async () => 'not_paused',
}));
mock.module('../../services/workflow/auto-run/theme-auto-run-service', () => ({
  getAutoRunState: async () => ({ enabled: true, status: 'running', currentTaskId: null }),
}));
mock.module('../../services/workflow/auto-run/head-claim/claim-theme-head', () => ({
  claimThemeHeadIfUnchanged: async () => true,
}));

/** The two ways a planner run starts after a plan change. */
export const advanceWorkflow = mock(async () => ({}));
mock.module('../../services/workflow/workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow }) },
}));
export const persistPlanRevisionCore = mock(async () => {});
mock.module('../../services/workflow/plan-revision-persistence', () => ({
  persistPlanRevisionCore,
  mapAnswerSourceLabelToRevisionSource: () => 'ui',
}));

/** Record one entry into `awaiting_question`. */
export function pause(
  cause = 'file_saved:question',
  metadata: Record<string, unknown> = {
    previousStatus: 'in_progress',
    kind: 'execution_continuation',
  },
  fromStatus: string | null = 'in_progress',
): void {
  store.pauses.push({
    id: store.pauses.length + 1,
    cause,
    toStatus: 'awaiting_question',
    fromStatus,
    metadata: JSON.stringify(metadata),
  });
}

/** An implementer waiting on its continuation question, with an approved plan. */
export function resetStore(): void {
  Object.assign(store, {
    workflowStatus: 'awaiting_question',
    plan: planWith([PLANNED]),
    planVersion: 1,
    question: '# 実装フェーズからの質問',
    pauses: [],
    transitions: [],
    afterPlanRead: null,
    failNextResume: false,
    failPlanRead: false,
  });
  pause();
  for (const m of [writePlan, enqueue, advanceWorkflow, persistPlanRevisionCore]) m.mockClear();
  releaseHalt.mockClear();
  reconcile.mockClear();
  warn.mockClear();
}

/** How many times the plan itself was saved. */
export const planWrites = () => writePlan.mock.calls.filter((c) => c[1] === 'plan').length;
