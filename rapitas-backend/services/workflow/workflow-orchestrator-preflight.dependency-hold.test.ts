/**
 * workflow-orchestrator-preflight.dependency-hold.test
 *
 * Task 1600: a prerequisite registered while a task was already running went
 * unnoticed — the 開始条件 (#1559) was only checked before the first research.
 * It is now also checked right before the implementer, and the refusal carries
 * `holdKind: 'dependency'` so the runner gives the theme slot back.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = () => {};
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: noop, warn: noop, error: noop, debug: noop }),
}));
mock.module('../../config', () => ({ prisma: { task: { update: async () => ({}) } } }));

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
const TRANSITIONS = {
  draft: { role: 'researcher', outputFile: 'research', nextStatus: 'research_done' },
  plan_approved: { role: 'implementer', outputFile: null, nextStatus: 'in_progress' },
};
mock.module('./workflow-mode-config', () => ({
  getModeSettings: async () => ({ includePlan: true }),
  buildTransitions: () => TRANSITIONS,
  selectProvisionalMode: async () => 'standard',
}));
mock.module('../intake', () => ({ ensureIntakeReady: async () => ({ status: 'ready' }) }));

let openPrereqs = 0;
mock.module('./workflow-prerequisites-gate', () => ({
  refuseWhilePrerequisitesOpen: async (_taskId: number, role: string, status: string) =>
    openPrereqs > 0 ? { success: false, role, status, error: 'waiting on #3' } : null,
}));

const { runPreflight } = await import('./workflow-orchestrator-preflight');

const base = {
  id: 10,
  status: 'in-progress',
  workflowMode: 'standard',
  workflowModeOverride: 'standard',
  title: 't',
};

beforeEach(() => {
  openPrereqs = 0;
});

describe('runPreflight — dependency hold before the implementer', () => {
  test('an open prerequisite at plan_approved refuses with holdKind dependency', async () => {
    task = { ...base, workflowStatus: 'plan_approved' };
    openPrereqs = 1;
    const r = await runPreflight(10);
    expect(r.done).toBe(true);
    expect(r.done && r.result).toMatchObject({
      success: false,
      role: 'implementer',
      status: 'plan_approved',
      holdKind: 'dependency',
    });
  });

  test('no open prerequisite at plan_approved proceeds to the implementer', async () => {
    task = { ...base, workflowStatus: 'plan_approved' };
    const r = await runPreflight(10);
    expect(r.done).toBe(false);
    expect(!r.done && r.transition.role).toBe('implementer');
  });

  test('the draft start refusal carries the same kind', async () => {
    task = { ...base, status: 'todo', workflowStatus: 'draft' };
    openPrereqs = 2;
    const r = await runPreflight(10);
    expect(r.done && r.result).toMatchObject({ success: false, holdKind: 'dependency' });
  });
});
