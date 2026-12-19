/**
 * visual-direction-preflight.test
 *
 * The stop reached through runPreflight, the entry the auto-run and the manual
 * advance both use (task 2061).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { installMocks, resetState, state, uiTask } from './visual-direction.test-helpers';

installMocks();
mock.module('../../task/task-resolver', () => ({
  resolveTaskWithThemeAndCategory: async (id: number) => ({
    ...state.tasks.find((t) => t.id === id),
    workflowMode: 'standard',
    workflowModeOverride: 'standard',
    theme: { workingDirectory: '/proj', defaultBranch: 'develop' },
  }),
}));
mock.module('../requirement-replan-dispatch', () => ({
  reviewedReplanTransition: async () => null,
}));
mock.module('../workflow-disabled', () => ({
  resolveEffectiveWorkflowDisabled: async () => false,
}));
mock.module('../github-outage/publish-wait-records', () => ({
  isPublishWaitParked: async () => false,
}));
mock.module('../workflow-prerequisites-gate', () => ({
  refuseWhilePrerequisitesOpen: async () => null,
}));
mock.module('../artifact-reuse-reconciler', () => ({
  reconcileStatusFromExistingArtifacts: async (_id: number, status: string) => ({
    status,
    advanced: false,
  }),
}));
mock.module('../workflow-mode-config', () => ({
  getModeSettings: async () => ({ includePlan: true }),
  buildTransitions: () => ({
    draft: { role: 'researcher', outputFile: 'research', nextStatus: 'research_done' },
  }),
}));
mock.module('../no-change-shortcut/preflight-sweep', () => ({
  settleShortcutAtPreflight: async () => undefined,
}));
let onIntake = () => {};
mock.module('../../intake', () => ({
  ensureIntakeReady: async () => {
    onIntake();
    return { status: 'ready' };
  },
}));

const { runPreflight } = await import('../workflow-orchestrator-preflight');

beforeEach(() => {
  resetState();
  onIntake = () => {};
  state.tasks.push(uiTask(10), uiTask(11));
});

describe('runPreflight — visual direction', () => {
  it('stops the first screen task at the question', async () => {
    const r = await runPreflight(10);
    expect(r.done && r.result).toMatchObject({ success: true, status: 'awaiting_question' });
    expect(state.transitions[0].cause).toBe('visual_direction_question');
  });

  it('holds another screen task of the theme and names who it waits on', async () => {
    await runPreflight(10);
    const r = await runPreflight(11);
    expect(r.done && r.result).toMatchObject({
      success: false,
      skipped: true,
      status: 'draft',
      holdKind: 'visual_direction',
      holdPeerTaskIds: [10],
    });
  });

  it('judges the title and spec that intake saved', async () => {
    state.tasks[0].title = '[F-01] 保存';
    onIntake = () => {
      state.tasks[0].title = '[UI] 画面';
    };
    const r = await runPreflight(10);
    expect(r.done && r.result).toMatchObject({ status: 'awaiting_question' });
  });

  it('lets a project without screens and one with visual.md go on to research', async () => {
    state.tasks[0].title = '[F-01] 保存';
    const plain = await runPreflight(10);
    expect(!plain.done && plain.transition.role).toBe('researcher');
    state.docs['design/visual.md'] = '# 決まり';
    expect((await runPreflight(11)).done).toBe(false);
    expect(state.transitions).toHaveLength(0);
  });
});
