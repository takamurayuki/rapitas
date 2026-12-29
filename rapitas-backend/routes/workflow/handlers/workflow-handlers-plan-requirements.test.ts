/**
 * workflow-handlers-plan-requirements.test
 *
 * The screen asks which schema files of a plan need the human override; the
 * answer must come from the same reading the approval check uses (task 2282).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const resolveTaskWorkflowState = mock(async (): Promise<unknown> => ({ id: 1 }));
const readWorkflowFile = mock(async (): Promise<string | null> => '# plan');
const selectTaskSchemaPaths = mock(async (): Promise<string[]> => []);

mock.module('../../../services/task/task-resolver', () => ({ resolveTaskWorkflowState }));
mock.module('../../../services/workflow/workflow-file-utils', () => ({ readWorkflowFile }));
mock.module('../../../services/workflow/report-deliverable/report-schema-paths', () => ({
  selectTaskSchemaPaths,
}));

const { handleGetPlanApprovalRequirements } = await import('./workflow-handlers-plan-requirements');

const call = (taskId = '1') => handleGetPlanApprovalRequirements({ params: { taskId } });

describe('handleGetPlanApprovalRequirements', () => {
  beforeEach(() => {
    resolveTaskWorkflowState.mockReset();
    resolveTaskWorkflowState.mockResolvedValue({ id: 1 });
    readWorkflowFile.mockReset();
    readWorkflowFile.mockResolvedValue('# plan');
    selectTaskSchemaPaths.mockReset();
    selectTaskSchemaPaths.mockResolvedValue([]);
  });

  test('対象ありならスキーマのパスを返す', async () => {
    selectTaskSchemaPaths.mockResolvedValue(['prisma/schema/a.prisma']);
    expect(await call()).toEqual({ success: true, schemaPaths: ['prisma/schema/a.prisma'] });
    expect(readWorkflowFile).toHaveBeenCalledWith(1, 'plan');
    expect(selectTaskSchemaPaths).toHaveBeenCalledWith(1, '# plan');
  });

  test('対象なしなら空の配列を返す', async () => {
    expect(await call()).toEqual({ success: true, schemaPaths: [] });
  });

  test('計画が無い・読めないときは空の本文で判定する', async () => {
    readWorkflowFile.mockResolvedValue(null);
    await call();
    readWorkflowFile.mockRejectedValue(new Error('read failed'));
    await call();
    expect(selectTaskSchemaPaths.mock.calls as unknown[]).toEqual([
      [1, ''],
      [1, ''],
    ]);
  });

  test('タスクが無ければ NotFoundError', async () => {
    resolveTaskWorkflowState.mockResolvedValue(null);
    await expect(call()).rejects.toMatchObject({ statusCode: 404 });
  });

  test('不正な ID は 400 で、何も読まない', async () => {
    await expect(call('abc')).rejects.toMatchObject({ statusCode: 400 });
    expect(readWorkflowFile).not.toHaveBeenCalled();
  });
});
