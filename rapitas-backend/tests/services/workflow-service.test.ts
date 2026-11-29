/**
 * Workflow Orchestrator テスト
 * WorkflowOrchestrator クラスのユニットテスト
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import {
  WorkflowOrchestrator,
  acquireTaskExecutionLock,
  intakeReadyMock,
  mockPrisma,
  releaseTaskExecutionLock,
  resetAllMocks,
  resolveSystemPromptContent,
} from './workflow-service.test-support';

describe('WorkflowOrchestrator', () => {
  let orchestrator: InstanceType<typeof WorkflowOrchestrator>;

  beforeEach(() => {
    resetAllMocks();
    // NOTE: resetAllMocks() calls mockReset() on every mock, removing the factory
    // implementation. Restore the default return for aIAgentConfig so that the
    // "no role config" path can call findUnique(...).catch(...) without throwing.
    mockPrisma.aIAgentConfig.findUnique.mockResolvedValue(null);
    mockPrisma.aIAgentConfig.findFirst.mockResolvedValue(null);
    mockPrisma.taskDependency.findMany.mockResolvedValue([]);
    // Lives outside mockPrisma, so resetAllMocks() keeps its call history.
    intakeReadyMock.mockClear();
    // Reset singleton for clean tests
    (WorkflowOrchestrator as unknown as { instance: undefined }).instance = undefined;
    orchestrator = WorkflowOrchestrator.getInstance();
  });

  describe('getInstance', () => {
    test('シングルトンインスタンスを返すこと', () => {
      const a = WorkflowOrchestrator.getInstance();
      const b = WorkflowOrchestrator.getInstance();
      expect(a).toBe(b);
    });
  });

  describe('advanceWorkflow', () => {
    test('タスクが見つからない場合エラーを返すこと', async () => {
      mockPrisma.task.findUnique.mockResolvedValue(null);

      const result = await orchestrator.advanceWorkflow(999);
      expect(result.success).toBe(false);
      expect(result.error).toContain('タスクが見つかりません');
    });

    test('既にフェーズ実行中(ロック保持)なら skipped を返しエージェントを起動しない', async () => {
      mockPrisma.task.findUnique.mockResolvedValue({
        id: 7777,
        title: 'Locked Task',
        description: 'desc',
        workflowStatus: 'research_done',
        workflowMode: 'comprehensive',
        theme: null,
        themeId: null,
      });

      // Simulate another trigger already running a phase for this task.
      acquireTaskExecutionLock(7777);
      try {
        const result = await orchestrator.advanceWorkflow(7777);
        expect(result.skipped).toBe(true);
        expect(result.success).toBe(true);
        // No agent session is created on the skip path.
        expect(mockPrisma.agentSession.create).not.toHaveBeenCalled();
      } finally {
        releaseTaskExecutionLock(7777);
      }
    });

    test('ロール設定がない場合エラーを返すこと', async () => {
      mockPrisma.task.findUnique.mockResolvedValue({
        id: 1,
        title: 'Test Task',
        description: 'desc',
        workflowStatus: 'draft',
        workflowMode: 'comprehensive',
        theme: null,
        themeId: null,
      });
      mockPrisma.workflowRoleConfig.findFirst.mockResolvedValue(null);

      const result = await orchestrator.advanceWorkflow(1);
      expect(result.success).toBe(false);
      expect(result.error).toContain('エージェントが割り当てられていません');
      // Both gates must hit the mocks; a real DB read here is what timed out.
      expect(mockPrisma.taskDependency.findMany).toHaveBeenCalled();
      expect(intakeReadyMock).toHaveBeenCalledWith(1);
    });

    test('ロールが無効化されている場合エラーを返すこと', async () => {
      mockPrisma.task.findUnique.mockResolvedValue({
        id: 1,
        title: 'Test Task',
        description: 'desc',
        workflowStatus: 'draft',
        workflowMode: 'comprehensive',
        theme: null,
        themeId: null,
      });
      mockPrisma.workflowRoleConfig.findFirst.mockResolvedValue({
        role: 'researcher',
        isEnabled: false,
        agentConfigId: 1,
        agentConfig: { id: 1, agentType: 'claude-code', name: 'Claude', modelId: null },
      });

      const result = await orchestrator.advanceWorkflow(1);
      expect(result.success).toBe(false);
      expect(result.error).toContain('無効化されています');
    });

    test('遷移不可のステータスでエラーを返すこと', async () => {
      mockPrisma.task.findUnique.mockResolvedValue({
        id: 1,
        title: 'Test Task',
        description: 'desc',
        workflowStatus: 'completed',
        workflowMode: 'comprehensive',
        theme: null,
        themeId: null,
      });

      const result = await orchestrator.advanceWorkflow(1);
      expect(result.success).toBe(false);
      expect(result.error).toContain('次のフェーズを実行できません');
    });

    test('workflowModeがlightweightの場合も適切に動作すること', async () => {
      mockPrisma.task.findUnique.mockResolvedValue({
        id: 1,
        title: 'Test Task',
        description: 'desc',
        workflowStatus: 'completed',
        workflowMode: 'lightweight',
        theme: null,
        themeId: null,
      });

      const result = await orchestrator.advanceWorkflow(1);
      expect(result.success).toBe(false);
      // "completed" has no transition in lightweight mode
      expect(result.error).toContain('次のフェーズを実行できません');
    });

    test('workflowModeがstandardの場合も適切に動作すること', async () => {
      mockPrisma.task.findUnique.mockResolvedValue({
        id: 1,
        title: 'Test Task',
        description: 'desc',
        workflowStatus: 'verify_done',
        workflowMode: 'standard',
        theme: null,
        themeId: null,
      });

      const result = await orchestrator.advanceWorkflow(1);
      expect(result.success).toBe(false);
      // "verify_done" has no transition in standard mode
      expect(result.error).toContain('次のフェーズを実行できません');
    });
  });

  describe('resolveSystemPromptContent', () => {
    beforeEach(() => {
      resetAllMocks();
    });

    test('B-2: DB に record が存在する場合、DB の content を返すこと', async () => {
      mockPrisma.systemPrompt.findFirst.mockResolvedValue({ content: 'DB_CONTENT' });

      const result = await resolveSystemPromptContent('workflow_role_researcher');
      expect(result).toBe('DB_CONTENT');
    });

    test('B-1: DB が null かつ DEFAULT_SYSTEM_PROMPTS に key が存在する場合、fallback content を返すこと', async () => {
      mockPrisma.systemPrompt.findFirst.mockResolvedValue(null);

      const result = await resolveSystemPromptContent('workflow_role_researcher');
      expect(result).toBe('FALLBACK_CONTENT');
    });

    test("B-1': DB が null かつ DEFAULT_SYSTEM_PROMPTS にも key がない場合、空文字を返すこと", async () => {
      mockPrisma.systemPrompt.findFirst.mockResolvedValue(null);

      const result = await resolveSystemPromptContent('workflow_role_auto_verifier');
      expect(result).toBe('');
    });

    test('B-2 エッジ: DB record の content が空文字でも DEFAULT_SYSTEM_PROMPTS へフォールバックしないこと', async () => {
      // NOTE: DB record が存在する = DB の意図。content が空文字でも record がある以上 B-2 扱い。
      mockPrisma.systemPrompt.findFirst.mockResolvedValue({ content: '' });

      const result = await resolveSystemPromptContent('workflow_role_researcher');
      expect(result).toBe('');
    });
  });
});
