/**
 * workflow-orchestrator.theme-slot.test
 *
 * Task 1574: with the theme's auto-run enabled, advanceWorkflow starts the
 * implementer only for a task that holds a theme slot AND a running queue item.
 * Runs the REAL gate inside WorkflowOrchestrator.advanceWorkflow, the entry
 * every post-approval path goes through, in all three modes.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

let taskThemeId: number | null;
let enabled: boolean;
let headTaskId: number | null;
let hasRunningItem: boolean;
let transitions: Array<{ cause: string; metadata: string }> = [];
const enqueued: unknown[] = [];

const mockPrisma = {
  calendarBusyBlock: { findMany: async () => [] },
  calendarSyncState: {
    findFirst: async () => null,
    update: async () => ({}),
    create: async () => ({}),
  },
  task: {
    findUnique: async () => ({
      themeId: taskThemeId,
      parentId: null,
      workflowStatus: 'plan_approved',
      workflowMode: null,
    }),
  },
  themeAutoRun: {
    findFirst: async () => ({
      themeId: 1,
      enabled,
      status: 'running',
      currentTaskId: headTaskId,
      companionTasksJson: null,
    }),
  },
  workflowQueueItem: {
    findFirst: async (a: { where: { status: unknown } }) => {
      if (a.where.status === 'running') return hasRunningItem ? { id: 11 } : null;
      return hasRunningItem ? { id: 11, themeId: 1, status: 'running' } : null;
    },
  },
  agentExecution: { findMany: async () => [] },
  activityLog: { create: async () => ({}) },
  workflowTransition: {
    findMany: async () => [],
    findFirst: async () => null,
    create: async (a: { data: { cause: string; metadata: string } }) => {
      transitions.push(a.data);
      return {};
    },
  },
};

mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../config', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: () => Promise.resolve(),
  logger: noopLogger,
  createLogger: () => noopLogger,
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => ({}),
  getProjectRoot: () => '/tmp/rapitas-test',
}));
mock.module('../../config/database', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../agents/task-execution-lock', () => ({
  getTaskExecutionCancellationVersion: () => 0,
  getTaskExecutionLockOwner: () => Symbol.for('theme-slot-lock'),
  DEFAULT_LOCK_TTL_MS: 30 * 60 * 1000,
  WORKFLOW_LOCK_TTL_MS: 30 * 60 * 1000,
  acquireTaskExecutionLock: mock(() => true),
  releaseTaskExecutionLock: mock(() => {}),
  isTaskExecutionLocked: mock(() => true),
}));
mock.module('./workflow-queue', () => ({
  isTaskTerminalForQueue: () => false,
  WorkflowQueueService: {
    getInstance: () => ({
      enqueue: async (item: unknown) => {
        enqueued.push(item);
        return {};
      },
    }),
  },
}));

let preflight: { workflowMode: string; currentStatus: string };
mock.module('./workflow-orchestrator-preflight', () => ({
  runPreflight: mock(async () => ({
    done: false,
    task: {
      id: 7,
      themeId: taskThemeId,
      theme: taskThemeId === null ? null : { workingDirectory: null },
    },
    transition: { role: 'implementer', nextStatus: 'in_progress' },
    ...preflight,
  })),
}));
mock.module('./workflow-orchestrator-plan-guard', () => ({
  guardPlanValidity: mock(async () => ({ done: false })),
}));
mock.module('./workflow-orchestrator-protected-path-guard', () => ({
  PROTECTED_PATH_ESCALATION_CAUSE: 'protected_path_mode_escalated',
  plannedChangeSection: () => '',
  guardProtectedPathMode: mock(async () => ({ done: false })),
}));
// Reaching agent preparation means the implementer would start.
const prepMock = mock(async () => ({
  done: true,
  result: { success: false, role: 'implementer', status: 'plan_approved', error: 'reached' },
}));
mock.module('./workflow-orchestrator-agent-prep', () => ({ prepareAgentAndPrompt: prepMock }));
mock.module('./workflow-orchestrator-execute', () => ({
  executeAgentWithFallback: mock(async () => ({ success: true, role: 'implementer' })),
}));

process.env.RAPITAS_IMPLEMENT_OVERLAP_HOLD = 'off';
process.env.RAPITAS_CALENDAR_GATE_ENABLED = 'false';

const { WorkflowOrchestrator } = await import('./workflow-orchestrator');
const { resetRecheckHoldState } = await import('./auto-run/parallel/recheck/recheck-state');

const advance = () => WorkflowOrchestrator.getInstance().advanceWorkflow(7, 'ja');

const MODES = [
  { workflowMode: 'standard', currentStatus: 'plan_approved' },
  { workflowMode: 'comprehensive', currentStatus: 'plan_approved' },
  { workflowMode: 'lightweight', currentStatus: 'research_done' },
];

const HELD = [
  { name: '枠のみ', head: 7, item: false, reason: 'no_running_item', missing: 'running_item' },
  { name: '項目のみ', head: 10, item: true, reason: 'not_enrolled', missing: 'slot' },
  { name: '両方なし', head: null, item: false, reason: 'not_enrolled', missing: 'slot' },
];

beforeEach(() => {
  taskThemeId = 1;
  enabled = true;
  headTaskId = 7;
  hasRunningItem = true;
  transitions = [];
  enqueued.length = 0;
  prepMock.mockClear();
  resetRecheckHoldState();
});

for (const m of MODES) {
  describe(`advanceWorkflow — theme slot gate (${m.workflowMode})`, () => {
    beforeEach(() => {
      preflight = m;
    });

    for (const c of HELD) {
      it(`${c.name}: 実装を始めず、理由を残して themeId 付きで待たせる`, async () => {
        headTaskId = c.head;
        hasRunningItem = c.item;
        const r = await advance();
        expect(r.skipped).toBe(true);
        expect(r.held).toContain(c.reason);
        expect(prepMock).not.toHaveBeenCalled();
        const held = transitions.filter((t) => t.cause === 'parallel_recheck_held');
        expect(held.map((t) => JSON.parse(t.metadata))).toEqual([
          expect.objectContaining({ reason: c.reason, missing: c.missing }),
        ]);
        expect(enqueued).toEqual(c.item ? [] : [{ taskId: 7, themeId: 1, priority: 50 }]);
      });
    }

    it('枠と running 項目の両方があれば実装準備まで進む', async () => {
      const r = await advance();
      expect(r.error).toBe('reached');
      expect(prepMock).toHaveBeenCalledTimes(1);
    });

    it('自動実行が無効のテーマは従来どおり進む', async () => {
      enabled = false;
      headTaskId = null;
      hasRunningItem = false;
      expect((await advance()).error).toBe('reached');
      expect(enqueued).toEqual([]);
    });

    it('themeId なしのタスクは従来どおり進む', async () => {
      taskThemeId = null;
      headTaskId = null;
      hasRunningItem = false;
      expect((await advance()).error).toBe('reached');
      expect(enqueued).toEqual([]);
    });
  });
}
