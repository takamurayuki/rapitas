/**
 * workflow-api-executor.test
 *
 * Covers executeAPIAgent: stop handling, the critic-rejection guard, local-LLM
 * routing + paid-API fallback, per-agentType dispatch, the theme-workdir
 * directive (implementer-only) and error propagation. Persistence, the verify
 * gate and auto-advance live in workflow-api-executor.persistence.test.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import { ExecutionCancelledError } from '../agents/execution-cancelled-error';
import {
  mockSessionUpdate,
  mockExecutionUpdate,
  mockTaskUpdate,
  mockWriteWorkflowFile,
  mockCallAnthropicAPI,
  mockCallOpenAIAPI,
  mockDecryptApiKey,
  mockResolveTaskWithTheme,
  mockAssessComplexity,
  mockSendAIMessage,
  mockCriticRejectedSince,
  mockAdvanceWorkflow,
  resetMocks,
  run,
} from '../../tests/helpers/workflow-api-executor-fixtures';

describe('executeAPIAgent — stopped preparation', () => {
  beforeEach(resetMocks);

  test('stop during theme lookup prevents the provider call', async () => {
    let stopped = false;
    mockResolveTaskWithTheme.mockImplementation(async () => {
      stopped = true;
      return null;
    });
    await expect(
      run({
        assertOwnership: () => {
          if (stopped) throw new ExecutionCancelledError('ownership revoked');
        },
      }),
    ).rejects.toThrow('ownership revoked');
    expect(mockCallAnthropicAPI).not.toHaveBeenCalled();
    expect(mockSendAIMessage).not.toHaveBeenCalled();
    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
  });

  test('stop while awaiting provider output prevents saving or advancing', async () => {
    let stopped = false;
    mockCallAnthropicAPI.mockImplementation(async () => {
      stopped = true;
      return 'late output';
    });
    await expect(
      run({
        assertOwnership: () => {
          if (stopped) throw new ExecutionCancelledError('ownership revoked');
        },
      }),
    ).rejects.toThrow('ownership revoked');
    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockAdvanceWorkflow).not.toHaveBeenCalled();
  });
});

describe('executeAPIAgent — critic-rejection guard', () => {
  beforeEach(resetMocks);

  test('critic 差し戻し後は保存もステータス前進もせず失敗として返す', async () => {
    mockCriticRejectedSince.mockResolvedValue(true);
    const result = await run();

    expect(mockWriteWorkflowFile).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.executionId).toBe(10);
    // Session/execution rows are still closed so nothing is left dangling.
    expect(mockSessionUpdate).toHaveBeenCalled();
    expect(mockExecutionUpdate).toHaveBeenCalled();
  });
});

describe('executeAPIAgent — happy path dispatch', () => {
  beforeEach(resetMocks);

  test('calls the anthropic API by default and persists research.md', async () => {
    const result = await run();

    expect(mockCallAnthropicAPI).toHaveBeenCalledTimes(1);
    expect(mockCallOpenAIAPI).not.toHaveBeenCalled();
    expect(mockWriteWorkflowFile).toHaveBeenCalledWith(1, 'research', 'anthropic output');
    expect(mockTaskUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { workflowStatus: 'research_done' },
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe('research_done');
    expect(result.executionId).toBe(10);
  });

  test('defaults the anthropic model when agentConfig.modelId is null', async () => {
    await run();
    const [, model] = mockCallAnthropicAPI.mock.calls[0] as [string, string, string, string];
    expect(model).toBe('claude-sonnet-4-20250514');
  });

  test('dispatches to the openai caller for agentType openai (no endpoint)', async () => {
    await run({ agentConfig: { agentType: 'openai', modelId: 'gpt-4o-mini' } });
    expect(mockCallOpenAIAPI).toHaveBeenCalledWith(
      '',
      'gpt-4o-mini',
      expect.any(String),
      'context',
      undefined,
      expect.any(Function),
    );
  });

  test('dispatches to the openai caller with a custom endpoint for azure-openai', async () => {
    await run({
      agentConfig: { agentType: 'azure-openai', endpoint: 'https://my-azure.example.com' },
    });
    expect(mockCallOpenAIAPI).toHaveBeenCalledWith(
      '',
      'gpt-4o',
      expect.any(String),
      'context',
      'https://my-azure.example.com',
      expect.any(Function),
    );
  });

  test('throws for an unsupported agentType, recording the execution as failed', async () => {
    await expect(run({ agentConfig: { agentType: 'unknown-type' } })).rejects.toThrow(
      '未対応のAPIエージェントタイプ: unknown-type',
    );
    expect(mockExecutionUpdate).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { status: 'failed', output: expect.stringContaining('未対応のAPIエージェントタイプ') },
    });
    expect(mockSessionUpdate).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { status: 'completed', completedAt: expect.any(Date) },
    });
  });

  test('decrypts the API key when one is configured', async () => {
    await run({ agentConfig: { apiKeyEncrypted: 'enc:abc' } });
    expect(mockDecryptApiKey).toHaveBeenCalledWith('enc:abc');
  });
});

describe('executeAPIAgent — local LLM routing', () => {
  beforeEach(resetMocks);

  test('uses the local LLM output and skips the paid API when complexity allows it', async () => {
    mockAssessComplexity.mockReturnValue({
      level: 'low',
      score: 10,
      reasons: ['short'],
      canUseLocalLLM: true,
    });

    const result = await run({
      transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'verify_done' },
    });

    expect(mockSendAIMessage).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'ollama', enableRAG: true }),
    );
    expect(mockCallAnthropicAPI).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
  });

  test('falls back to the paid API when the local LLM call fails', async () => {
    mockAssessComplexity.mockReturnValue({
      level: 'low',
      score: 10,
      reasons: [],
      canUseLocalLLM: true,
    });
    mockSendAIMessage.mockRejectedValue(new Error('ollama unreachable'));

    const result = await run();

    expect(mockCallAnthropicAPI).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
  });
});

describe('executeAPIAgent — theme working-directory directive', () => {
  beforeEach(resetMocks);

  test('injects the working-directory directive for the implementer role', async () => {
    mockResolveTaskWithTheme.mockResolvedValue({ theme: { workingDirectory: '/work/project' } });

    await run({ transition: { role: 'implementer', outputFile: null, nextStatus: 'verify_done' } });

    const [, , prompt] = mockCallAnthropicAPI.mock.calls[0] as [string, string, string, string];
    expect(prompt).toContain('/work/project');
  });

  test('does not inject the directive for a non-implementer role', async () => {
    mockResolveTaskWithTheme.mockResolvedValue({ theme: { workingDirectory: '/work/project' } });

    await run({
      transition: { role: 'researcher', outputFile: 'research', nextStatus: 'research_done' },
    });

    const [, , prompt] = mockCallAnthropicAPI.mock.calls[0] as [string, string, string, string];
    expect(prompt).not.toContain('/work/project');
  });
});
