/**
 * workflow-orchestrator-preflight-intake.visual-rules.test
 *
 * A task filed before visual.md existed gets the criterion right before its
 * research, and does not start while that cannot be decided (task 2064).
 */
import { describe, it, expect, beforeEach, mock } from 'bun:test';
import {
  installMocks,
  resetState,
  state,
  uiTask,
} from './visual-direction/visual-direction.test-helpers';

installMocks();
mock.module('../intake', () => ({ ensureIntakeReady: async () => ({ status: 'ready' }) }));

const { runIntakeStage } = await import('./workflow-orchestrator-preflight-intake');
const { VISUAL_RULES_CRITERION } = await import('./visual-direction/visual-rules-project');

type Task = Parameters<typeof runIntakeStage>[0];
const start = () => {
  const task = { ...state.tasks[0] } as unknown as Task;
  return runIntakeStage(task, 10, 'researcher').then((result) => ({ task, result }));
};

beforeEach(() => {
  resetState();
  state.docs['design/visual.md'] = '# 見た目の決まり';
});

describe('runIntakeStage — visual rules', () => {
  it('adds the criterion before research', async () => {
    for (const title of ['[UI] 一覧', '[F-02] 一覧表示']) {
      state.tasks = [uiTask(10, { title })];
      const { task, result } = await start();
      expect(result).toBeNull();
      // The execution input is refreshed too, not only the stored row.
      expect(task.acceptanceCriteria).toContain(VISUAL_RULES_CRITERION);
    }
  });

  it('holds the task while presence cannot be read', async () => {
    state.tasks = [uiTask(10, { title: '[F-02] 一覧表示' })];
    state.statError = true;
    const { result } = await start();
    expect(result).toMatchObject({
      success: false,
      skipped: true,
      role: 'researcher',
      status: 'draft',
    });
    expect(result?.error).toContain('見た目の条件');
  });
});
