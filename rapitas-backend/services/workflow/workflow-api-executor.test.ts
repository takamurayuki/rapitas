/**
 * workflow-api-executor.test
 *
 * Covers executeAPIAgent: stop handling, the critic-rejection guard, local-LLM
 * routing + paid-API fallback, per-agentType dispatch, the theme-workdir
 * directive (implementer-only) and error propagation. Persistence, the verify
 * gate and auto-advance live in workflow-api-executor.persistence.test.
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import { tmpdir } from 'node:os';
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
  mockSessionFindFirst,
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

const mockGetDiff = mock(async (..._a: unknown[]): Promise<Array<Record<string, unknown>>> => []);
// Mirrors every value export of the module.
mock.module('../agents/orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: mockGetDiff,
  resolveBaseRef: async () => null,
}));

describe('executeAPIAgent — verifier diff body', () => {
  const record = {
    filename: 'services/a.ts',
    status: 'modified',
    additions: 3,
    deletions: 2,
    patch: 'diff --git a/services/a.ts b/services/a.ts\n@@ -1 +1 @@\n-old\n+new',
  };
  const sentContext = () => (mockCallAnthropicAPI.mock.calls.at(-1) as unknown[])[3] as string;
  const runRole = (role: 'verifier' | 'auto_verifier' | 'researcher' | 'implementer') =>
    run({
      transition:
        role === 'researcher'
          ? { role }
          : role === 'implementer'
            ? { role, outputFile: null, nextStatus: 'verify_done' }
            : { role, outputFile: 'verify', nextStatus: 'verify_done' },
    });

  beforeEach(() => {
    resetMocks();
    mockSessionFindFirst.mockResolvedValue({ worktreePath: tmpdir(), branchName: null });
    mockGetDiff.mockReset();
    mockGetDiff.mockResolvedValue([record]);
  });

  test('task 2071: an API verifier receives the diff body', async () => {
    for (const role of ['verifier', 'auto_verifier'] as const) {
      await runRole(role);
      expect(sentContext()).toStartWith('context\n\n# 差分の本文');
      expect(sentContext()).toMatch(/^diff --git/m);
      expect(sentContext()).toMatch(/^@@/m);
    }
  });

  test('task 2071: a verifier diff without patches falls back to the counted list', async () => {
    mockGetDiff.mockResolvedValue([{ ...record, patch: undefined }]);
    await runRole('verifier');
    expect(sentContext()).toContain('modified\tservices/a.ts (+3/-2)');
  });

  test('task 2071: other roles and a missing worktree get the context unchanged', async () => {
    for (const role of ['researcher', 'implementer'] as const) {
      await runRole(role);
      expect(sentContext()).toBe('context');
    }
    expect(mockGetDiff).not.toHaveBeenCalled();
    mockGetDiff.mockResolvedValue([]);
    await runRole('verifier');
    expect(sentContext()).toBe('context');
    mockSessionFindFirst.mockResolvedValue(null);
    await runRole('verifier');
    expect(sentContext()).toBe('context');
  });

  // The header asks the verifier to judge from the body, so a body that stops early or
  // leaves a file out must say so (review of #2202).
  test('a cut body names the files whose changes are not fully shown', async () => {
    const big = {
      ...record,
      filename: 'services/big.ts',
      patch: `diff --git big\n${'+x\n'.repeat(20000)}`,
    };
    const late = { ...record, filename: 'services/late.ts', patch: 'diff --git late\n+late' };
    const binary = { ...record, filename: 'assets/logo.png', patch: undefined };
    mockGetDiff.mockResolvedValue([record, big, late, binary]);
    await runRole('verifier');
    const sent = sentContext();
    // Boolean, so a failure does not print the 60k-character body.
    expect(sent.includes('本文が載っていない変更')).toBe(true);
    const note = sent.slice(sent.indexOf('本文が載っていない変更'));
    expect(note.length).toBeLessThan(600);
    expect(note).toContain('services/big.ts');
    expect(note).toContain('services/late.ts');
    expect(note).toContain('assets/logo.png');
    expect(note).not.toContain('services/a.ts');
    expect(note).toContain('未確認');
  });

  test('a body that shows every change carries no such note', async () => {
    await runRole('verifier');
    expect(sentContext()).not.toContain('本文が載っていない変更');
  });

  test('task 2071: an unreadable diff is reported to the API verifier', async () => {
    mockGetDiff.mockRejectedValue(new Error('git failed'));
    const result = await runRole('verifier');
    expect(sentContext()).toContain('本文を取得できませんでした');
    expect(mockGetDiff.mock.calls.at(-1)?.[3]).toEqual({ strict: true });
    expect(result.success).toBe(true);
  });
});
