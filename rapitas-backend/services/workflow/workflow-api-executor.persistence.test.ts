/**
 * workflow-api-executor.persistence.test
 *
 * Covers executeAPIAgent's output persistence and truncation, the verify.md
 * honesty/self-repair gate, and the implementer -> verifier auto-advance.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import {
  mockSessionUpdate,
  mockExecutionUpdate,
  mockTaskUpdate,
  noopLog,
  mockWriteWorkflowFile,
  mockExtractMarkdown,
  mockCallAnthropicAPI,
  mockWriteBlockedStatusDurable,
  mockValidateVerify,
  MEASURED,
  mockLoadMeasuredVerification,
  mockAttemptVerifyRepair,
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

describe('executeAPIAgent — verify.md honesty gate', () => {
  beforeEach(resetMocks);

  test('実測取得中に停止されたら完了・修復へ進まない（D5）', async () => {
    let stopped = false;
    mockLoadMeasuredVerification.mockImplementationOnce(async () => {
      expect(mockTaskUpdate).not.toHaveBeenCalled();
      stopped = true;
      return MEASURED;
    });
    await expect(
      run({
        transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'verify_done' },
        assertOwnership: () => {
          if (stopped) throw new ExecutionCancelledError('ownership revoked');
        },
      }),
    ).rejects.toThrow('ownership revoked');
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
    expect(mockAdvanceWorkflow).not.toHaveBeenCalled();
  });

  function runVerify(context: string = 'context') {
    return run({
      transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'verify_done' },
      context,
    });
  }

  test('advances normally when verify.md passes validation', async () => {
    mockValidateVerify.mockReturnValue({ ok: true, missingSections: [], severity: 0, summary: '' });
    const result = await runVerify();
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
    expect(result.status).toBe('verify_done');
    expect(mockTaskUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { workflowStatus: 'verify_done' },
    });
  });

  test('does not repair a low-severity validation failure', async () => {
    mockValidateVerify.mockReturnValue({
      ok: false,
      missingSections: ['x'],
      severity: 40,
      summary: 'minor gaps',
    });
    const result = await runVerify();
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
    expect(result.status).toBe('verify_done');
  });

  test('bounces back to the implementer when repair succeeds on a high-severity failure', async () => {
    mockValidateVerify.mockReturnValue({
      ok: false,
      missingSections: ['pass/fail'],
      severity: 90,
      summary: 'contradicts itself',
    });
    mockAttemptVerifyRepair.mockResolvedValue({
      bounced: true,
      newStatus: 'plan_approved',
      attempt: 1,
    });

    mockWriteWorkflowFile.mockResolvedValueOnce('persisted verification');
    const result = await runVerify();
    // The measured job the report's claim cites is looked up by task id and handed on as the 3rd argument.
    expect(mockLoadMeasuredVerification).toHaveBeenCalledWith(1, 'persisted verification');
    expect(mockValidateVerify).toHaveBeenCalledWith('persisted verification', undefined, MEASURED);

    expect(mockAttemptVerifyRepair).toHaveBeenCalledWith(
      1,
      'in_progress',
      'contradicts itself',
      'persisted verification',
    );
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(result.status).toBe('plan_approved');
  });

  test('blocks durably once repair attempts are exhausted, without advancing workflowStatus', async () => {
    mockValidateVerify.mockReturnValue({
      ok: false,
      missingSections: [],
      severity: 100,
      summary: 'exhausted repairs',
    });
    mockAttemptVerifyRepair.mockResolvedValue({ bounced: false });

    const result = await runVerify();

    expect(mockWriteBlockedStatusDurable).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 1, source: 'WorkflowAPIExecutor' }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toBe('exhausted repairs');
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockSessionUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: expect.objectContaining({ status: 'failed' }),
    });
    expect(mockExecutionUpdate).toHaveBeenCalledWith({
      where: { id: 10 },
      data: expect.objectContaining({ status: 'completed' }),
    });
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
