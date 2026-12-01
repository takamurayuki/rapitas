/**
 * workflow-api-executor — the API agent's plan save goes through the
 * declaration-breadth check before the status advances (task 1679).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  mockTaskUpdate,
  mockTaskFindUnique,
  resetMocks,
  run,
} from '../../tests/helpers/workflow-api-executor-fixtures';

const applyPlanBreadthGate = mock(async (_input: Record<string, unknown>) => ({
  bounced: false,
  reasons: [] as string[],
}));
mock.module('./plan-breadth', () => ({ applyPlanBreadthGate }));

const planRun = () =>
  run({ transition: { role: 'planner', outputFile: 'plan', nextStatus: 'plan_created' } });

describe('executeAPIAgent — declaration breadth', () => {
  beforeEach(() => {
    resetMocks();
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'research_done' });
    applyPlanBreadthGate.mockClear();
  });

  test('a sent-back plan does not advance and reports research_done', async () => {
    applyPlanBreadthGate.mockResolvedValueOnce({ bounced: true, reasons: ['broad'] });
    const result = await planRun();
    expect(applyPlanBreadthGate).toHaveBeenCalledWith({
      taskId: 1,
      content: 'anthropic output',
      fromStatus: 'research_done',
      language: 'ja',
    });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(result.status).toBe('research_done');
  });

  test('a plan that passes advances as before', async () => {
    const result = await planRun();
    expect(mockTaskUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { workflowStatus: 'plan_created' },
    });
    expect(result.status).toBe('plan_created');
  });

  test('other artifacts are not checked', async () => {
    await run();
    expect(applyPlanBreadthGate).not.toHaveBeenCalled();
  });
});
