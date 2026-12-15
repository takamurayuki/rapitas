/**
 * workflow-orchestrator-preflight.conflict-pr.test
 *
 * Task 1796: a conflict-resolution task whose PR was already merged or closed
 * must be settled by `runPreflight` itself, before the intake gate and any
 * agent. Uses the real conflict-pr-precheck; only the DB, GitHub and the
 * completion record are replaced.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = () => {};
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
}));

let taskWrites: Array<Record<string, unknown>> = [];
let transitions: Array<Record<string, unknown>> = [];
const db = {
  task: {
    updateMany: async ({ data }: { data: Record<string, unknown> }) => {
      taskWrites.push(data);
      return { count: 1 };
    },
    update: async () => ({}),
    findUnique: async () => ({ title: 'PR #7 の競合を解消' }),
  },
  workflowTransition: {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      transitions.push(data);
      return data;
    },
  },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
};
mock.module('../../config', () => ({ prisma: db }));
mock.module('../../config/database', () => ({ prisma: db }));

let remote: Record<string, unknown> | null = null;
let reads = 0;
mock.module('../agents/orchestrator/git-operations/pr/pr-merge-ops', () => ({
  readAuthoritativeMergeState: async () => {
    reads++;
    return remote;
  },
  mergePullRequest: async () => ({ success: false }),
}));

mock.module('../notes/deliverables/deliverable-completion', () => ({
  COMPLETION_MODES: ['recovery'],
  recordTaskCompletionTx: async () => {},
  completionRecordBatchOps: () => [],
  onTaskCompleted: () => {},
  completeWithRecord: async (
    client: typeof db,
    _taskId: number,
    _mode: string,
    write: (tx: unknown, at: Date) => Promise<{ count: number }>,
  ) => (await write(client, new Date())).count > 0,
}));

let task: Record<string, unknown> = {};
mock.module('../task/task-resolver', () => ({
  resolveTaskWithThemeAndCategory: async () => task,
}));
mock.module('./requirement-replan-dispatch', () => ({
  reviewedReplanTransition: async () => null,
}));
mock.module('./workflow-disabled', () => ({ resolveEffectiveWorkflowDisabled: async () => false }));
mock.module('./artifact-reuse-reconciler', () => ({
  reconcileStatusFromExistingArtifacts: async (_id: number, status: string) => ({
    status,
    advanced: false,
  }),
}));
mock.module('./workflow-orchestrator-metadata-complexity', () => ({
  computeMetadataComplexity: async () => null,
}));
mock.module('./workflow-mode-config', () => ({
  getModeSettings: async () => ({ includePlan: true }),
  buildTransitions: () => ({
    draft: { role: 'researcher', outputFile: 'research', nextStatus: 'research_done' },
  }),
  selectProvisionalMode: async () => 'standard',
}));
let intakeCalls = 0;
mock.module('../intake', () => ({
  ensureIntakeReady: async () => {
    intakeCalls++;
    return { status: 'ready' };
  },
}));
mock.module('./workflow-prerequisites-gate', () => ({
  refuseWhilePrerequisitesOpen: async () => null,
}));

const { runPreflight } = await import('./workflow-orchestrator-preflight');

const pr = (state: string, mergedAt: string | null) => ({
  number: 7,
  state,
  mergedAt,
  baseRefName: 'develop',
});

beforeEach(() => {
  taskWrites = [];
  transitions = [];
  reads = 0;
  intakeCalls = 0;
  task = {
    id: 10,
    title: 'PR #7 の競合を解消',
    githubPrId: 7,
    status: 'todo',
    workflowStatus: 'draft',
    workflowMode: 'standard',
    workflowModeOverride: 'standard',
    workingDirectory: null,
    theme: { repositoryUrl: 'https://github.com/o/r', workingDirectory: null },
  };
});

describe('runPreflight — conflict task whose PR is already settled', () => {
  test('MERGED completes the task before intake and records the reason', async () => {
    remote = pr('MERGED', '2026-12-03T00:00:00Z');
    const r = await runPreflight(10);
    expect(r.done && r.result).toMatchObject({ success: true, status: 'completed' });
    expect(intakeCalls).toBe(0);
    expect(taskWrites).toEqual([
      expect.objectContaining({ status: 'done', workflowStatus: 'completed' }),
    ]);
    expect(transitions).toEqual([expect.objectContaining({ cause: 'conflict_pr_merged' })]);
    expect(JSON.parse(String(transitions[0].metadata)).reason).toBe('相手の PR がマージ済み');
  });

  test('CLOSED cancels the task before intake', async () => {
    remote = pr('CLOSED', null);
    const r = await runPreflight(10);
    expect(r.done && r.result).toMatchObject({ success: false });
    expect(intakeCalls).toBe(0);
    expect(taskWrites).toEqual([expect.objectContaining({ status: 'cancelled' })]);
    expect(transitions).toEqual([expect.objectContaining({ cause: 'conflict_pr_closed' })]);
  });

  test.each([
    ['OPEN', pr('OPEN', null)],
    ['unreadable', null],
  ])('%s PR state runs the task as before', async (_label, state) => {
    remote = state;
    const r = await runPreflight(10);
    expect(r.done).toBe(false);
    expect(reads).toBe(1);
    expect(intakeCalls).toBe(1);
    expect(taskWrites).toEqual([]);
    expect(transitions).toEqual([]);
  });
});
