/**
 * workflow-api-executor.persistence.test
 *
 * Covers executeAPIAgent's output persistence and truncation, handing verify.md
 * to the shared save pipeline, and the implementer -> verifier auto-advance.
 * The gates and review behind that pipeline: .verify-review.test.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import { RequirementReplanHeldError } from '../../middleware/error-handler';
import {
  mockSessionCreate,
  mockSessionFindFirst,
  mockExecutionUpdate,
  mockTaskUpdate,
  mockTaskFindUnique,
  noopLog,
  mockWriteWorkflowFile,
  mockExtractMarkdown,
  mockCallAnthropicAPI,
  mockHandleSaveFile,
  mockAdvanceWorkflow,
  resetMocks,
  run,
} from '../../tests/helpers/workflow-api-executor-fixtures';

describe('executeAPIAgent — output persistence edge cases', () => {
  beforeEach(resetMocks);

  test('throws when outputFile is required but the agent produced blank output', async () => {
    mockCallAnthropicAPI.mockResolvedValue('   ');

    await expect(run()).rejects.toThrow('research.md was not generated');
    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
  });

  test('advances directly to nextStatus when the transition has no outputFile (implementer)', async () => {
    const result = await run({
      transition: { role: 'implementer', outputFile: null, nextStatus: 'verify_done' },
    });
    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
    expect(mockTaskUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { workflowStatus: 'verify_done' },
    });
    expect(result.status).toBe('verify_done');
  });

  test('falls back to the raw output when extractMarkdownFromOutput finds no report', async () => {
    mockExtractMarkdown.mockReturnValue(null);
    mockCallAnthropicAPI.mockResolvedValue('raw unwrapped output');

    await run();

    expect(mockWriteWorkflowFile).toHaveBeenCalledWith(1, 'research', 'raw unwrapped output');
  });

  test('truncates the persisted execution output to 10000 characters', async () => {
    mockCallAnthropicAPI.mockResolvedValue('x'.repeat(10050));
    await run();
    const call = mockExecutionUpdate.mock.calls[0]?.[0] as { data: { output: string } };
    expect(call.data.output.length).toBe(10000);
  });

  test('truncates the returned output to 2000 characters', async () => {
    mockCallAnthropicAPI.mockResolvedValue('y'.repeat(2500));
    const result = await run();
    expect(result.output?.length).toBe(2000);
  });
});

const runVerify = (assertOwnership?: () => void) =>
  run({
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'verify_done' },
    assertOwnership,
  });

/** Make the model call report `model` through the onModel callback. */
function reportModel(model: string) {
  mockCallAnthropicAPI.mockImplementation((async (...args: unknown[]) => {
    (args[4] as (name: string) => void)(model);
    return 'report';
  }) as never);
}

const executionWrites = () =>
  mockExecutionUpdate.mock.calls.map(
    (call) => (call as unknown as [{ data: Record<string, unknown> }])[0].data,
  );

describe('executeAPIAgent — verify.md goes to the shared save pipeline', () => {
  beforeEach(resetMocks);

  test('hands the report to handleSaveFile instead of writing or advancing itself', async () => {
    mockTaskFindUnique.mockResolvedValue({ workflowStatus: 'verify_done', status: 'in-progress' });
    const assertOwnership = () => {};

    const result = await runVerify(assertOwnership);

    expect(mockHandleSaveFile).toHaveBeenCalledWith({
      params: { taskId: '1', fileType: 'verify' },
      body: { content: 'anthropic output', language: 'ja' },
      set: { status: 200 },
      assertOwnership,
    });
    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, status: 'verify_done', executionId: 10 });
  });

  test('closes the run with the reported model before the save, and only once', async () => {
    reportModel('claude-opus-5-5');
    let writesAtSave = 0;
    mockHandleSaveFile.mockImplementation(async () => {
      writesAtSave = executionWrites().length;
      return { success: true };
    });

    await runVerify();

    expect(writesAtSave).toBe(1);
    expect(executionWrites()).toEqual([
      expect.objectContaining({ status: 'completed', modelName: 'claude-opus-5-5' }),
    ]);
  });

  test('records no model when the response names none', async () => {
    await runVerify();
    expect(executionWrites()[0]).not.toHaveProperty('modelName');
  });

  test.each([
    ['a bounce', { workflowStatus: 'plan_approved', status: 'in-progress' }, true],
    ['a blocked task', { workflowStatus: 'in_progress', status: 'blocked' }, false],
    [
      'a review hold',
      { workflowStatus: 'in_progress', status: 'blocked', haltReason: 'awaiting_review_decision' },
      true,
    ],
  ])('reports %s with the real status', async (_label, row, success) => {
    mockTaskFindUnique.mockResolvedValue(row);
    const result = await runVerify();
    expect(result.success).toBe(success);
    expect(result.status as string).toBe(row.workflowStatus);
  });

  test('a 202 (another review pending) stores nothing and reports the live status', async () => {
    mockHandleSaveFile.mockImplementation(async (ctx) => {
      ctx.set.status = 202;
      return { success: true, reviewPending: true };
    });
    const result = await runVerify();
    expect(result).toMatchObject({ success: true, status: 'in_progress' });
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  test('a 422 rejection fails the execution without a second ledger write', async () => {
    mockHandleSaveFile.mockImplementation(async (ctx) => {
      ctx.set.status = 422;
      return { error: 'rejected report' };
    });
    await expect(runVerify()).rejects.toThrow('rejected report');
    expect(executionWrites().at(-1)).toEqual({
      status: 'failed',
      errorMessage: 'rejected report',
    });
  });

  test('a requirement-replan hold is passed on unchanged', async () => {
    mockHandleSaveFile.mockRejectedValue(new RequirementReplanHeldError('theme_paused'));
    await expect(runVerify()).rejects.toBeInstanceOf(RequirementReplanHeldError);
  });

  test('an unreadable task row after the save is not a failed run', async () => {
    mockTaskFindUnique.mockRejectedValue(new Error('db busy'));
    const result = await runVerify();
    expect(result).toMatchObject({ success: true, status: 'verify_done' });
  });

  test('a stop after the run is closed prevents the save（D5）', async () => {
    let stopped = false;
    mockExecutionUpdate.mockImplementationOnce(async () => {
      stopped = true;
      return {};
    });
    await expect(
      runVerify(() => {
        if (stopped) throw new ExecutionCancelledError('ownership revoked');
      }),
    ).rejects.toThrow('ownership revoked');
    expect(mockHandleSaveFile).not.toHaveBeenCalled();
    expect(executionWrites().at(-1)).toMatchObject({ status: 'cancelled' });
  });
});

describe('executeAPIAgent — verifier worktree', () => {
  beforeEach(resetMocks);

  const sessionData = () =>
    (mockSessionCreate.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0].data;

  test('copies an existing worktree and branch to the verifier session', async () => {
    mockSessionFindFirst.mockResolvedValue({ worktreePath: tmpdir(), branchName: 'feature/t1' });
    await runVerify();
    expect(sessionData()).toMatchObject({ worktreePath: tmpdir(), branchName: 'feature/t1' });
  });

  test('copies nothing when the directory is gone', async () => {
    mockSessionFindFirst.mockResolvedValue({
      worktreePath: join(tmpdir(), 'rapitas-no-such-worktree-1689'),
      branchName: 'feature/t1',
    });
    await runVerify();
    expect(sessionData()).not.toHaveProperty('worktreePath');
    expect(sessionData()).not.toHaveProperty('branchName');
  });

  test('a failed read copies nothing and still verifies', async () => {
    mockSessionFindFirst.mockRejectedValue(new Error('db busy'));
    const result = await runVerify();
    expect(sessionData()).not.toHaveProperty('worktreePath');
    expect(result.success).toBe(true);
  });

  test('other roles do not look a worktree up', async () => {
    await run();
    expect(mockSessionFindFirst).not.toHaveBeenCalled();
  });
});

describe('executeAPIAgent — implementer auto-advance', () => {
  beforeEach(resetMocks);

  test('schedules advanceWorkflow after the implementer phase completes', async () => {
    await run({ transition: { role: 'implementer', outputFile: null, nextStatus: 'verify_done' } });
    await new Promise((resolve) => setTimeout(resolve, 1050));
    expect(mockAdvanceWorkflow).toHaveBeenCalledWith(1, 'ja');
  });

  test('logs (instead of throwing unhandled) when the scheduled auto-advance rejects', async () => {
    mockAdvanceWorkflow.mockRejectedValueOnce(new Error('advance failed'));
    await run({ transition: { role: 'implementer', outputFile: null, nextStatus: 'verify_done' } });
    await new Promise((resolve) => setTimeout(resolve, 1050));
    expect(noopLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      '[WorkflowAPIExecutor] Failed to auto-advance to verifier',
    );
  });

  test('does not schedule an auto-advance for non-implementer roles', async () => {
    await run({
      transition: { role: 'researcher', outputFile: 'research', nextStatus: 'research_done' },
    });
    await new Promise((resolve) => setTimeout(resolve, 1050));
    expect(mockAdvanceWorkflow).not.toHaveBeenCalled();
  });
});
