/**
 * workflow-api-executor-generate
 *
 * The API path's model call: local LLM for low-complexity phases, else the
 * agent's paid API. Reports the model the response itself named — never the
 * configured one. Not responsible for persisting anything.
 */
import { createLogger } from '../../config/logger';
import { assessComplexity } from '../local-llm/complexity-assessor';
import { sendAIMessage } from '../../utils/ai-client';
import { callAnthropicAPI, callOpenAIAPI } from './workflow-api-callers';

const log = createLogger('workflow-api-executor');

/** Text of one model call and the model that answered, when it said so. */
export interface GeneratedOutput {
  output: string;
  modelName?: string;
}

/**
 * Produce the phase's text output with the local LLM or the agent's paid API.
 *
 * @param params - Task, agent, prompts and ownership check / タスク・エージェント・プロンプト
 * @returns The output and the reported model (absent when unreported) / 出力と報告されたモデル
 * @throws {Error} For an unsupported agent type or a failing paid API / 未対応の種別・API失敗
 */
export async function generateAgentOutput(params: {
  task: { title: string; description: string | null };
  role: Parameters<typeof assessComplexity>[1];
  agentConfig: { agentType: string; modelId: string | null; endpoint: string | null };
  apiKey: string;
  systemPrompt: string;
  context: string;
  assertOwnership?: () => void;
}): Promise<GeneratedOutput> {
  const { task, role, agentConfig, apiKey, systemPrompt, context, assertOwnership } = params;

  // NOTE: Complexity-based local LLM routing — low-complexity researcher/verifier phases
  // use Ollama with RAG to reduce API costs while maintaining quality.
  const complexity = assessComplexity(task, role, context.length);
  assertOwnership?.();

  if (complexity.canUseLocalLLM) {
    log.info(
      { role, score: complexity.score, reasons: complexity.reasons },
      '[WorkflowAPIExecutor] Delegating to local LLM (low complexity)',
    );
    try {
      const local = await sendAIMessage({
        provider: 'ollama',
        messages: [{ role: 'user', content: context }],
        systemPrompt,
        maxTokens: 4096,
        enableRAG: true,
        skipCache: false,
      });
      // A cached answer carries no model name, so none is recorded for it.
      if (local.content) return { output: local.content, modelName: local.modelName };
    } catch (localError) {
      // NOTE: Fall through to paid API if local LLM fails.
      log.warn(
        { err: localError },
        '[WorkflowAPIExecutor] Local LLM failed, falling back to paid API',
      );
    }
  }

  assertOwnership?.();
  let modelName: string | undefined;
  const onModel = (model: string) => {
    modelName = model;
  };
  let output: string;
  if (agentConfig.agentType === 'anthropic-api') {
    output = await callAnthropicAPI(
      apiKey,
      agentConfig.modelId || 'claude-sonnet-4-20250514',
      systemPrompt,
      context,
      onModel,
    );
  } else if (agentConfig.agentType === 'openai' || agentConfig.agentType === 'azure-openai') {
    const endpoint =
      agentConfig.agentType === 'azure-openai' ? agentConfig.endpoint || undefined : undefined;
    output = await callOpenAIAPI(
      apiKey,
      agentConfig.modelId || 'gpt-4o',
      systemPrompt,
      context,
      endpoint,
      onModel,
    );
  } else {
    throw new Error(`未対応のAPIエージェントタイプ: ${agentConfig.agentType}`);
  }
  return { output, modelName };
}
