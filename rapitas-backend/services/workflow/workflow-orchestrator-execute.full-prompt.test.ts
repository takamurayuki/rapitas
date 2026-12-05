/**
 * workflow-orchestrator-execute.full-prompt.test
 *
 * Task 1779: the workflow-level provider fallback runs another agent config,
 * which does not hold the previous conversation — it must be told to send the
 * full body. The first attempt keeps the normal selection.
 */
import { describe, expect, mock, test } from 'bun:test';

const calls: Array<{ config: { id: number }; forceFullPrompt: unknown }> = [];
mock.module('./workflow-agent-executor', () => ({
  executeCLIAgent: async (...args: unknown[]) => {
    calls.push({ config: args[2] as { id: number }, forceFullPrompt: args[10] });
    return { success: calls.length > 1, role: 'implementer', status: 'plan_approved' };
  },
  executeAPIAgent: async () => ({ success: true, role: 'implementer', status: 'plan_approved' }),
}));
let nextConfig: Record<string, unknown> = {};
mock.module('./workflow-provider-fallback', () => ({
  hasProviderErrorInOutput: async () => false,
  tryProviderFallback: async (p: { runAgent: (cfg: unknown) => Promise<unknown> }) =>
    p.runAgent(nextConfig),
}));
mock.module('./workflow-orchestrator-agent-config', () => ({
  resolveExecutableAgentConfig: async (config: unknown) => config,
}));
const stub = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => stub, logger: stub }));
mock.module('../../middleware/error-handler', () => ({
  RequirementReplanHeldError: class extends Error {},
}));
mock.module('../agents/orchestrator/shutdown-error', () => ({ isShutdownError: () => false }));

const { executeAgentWithFallback } = await import('./workflow-orchestrator-execute');

const config = {
  id: 1,
  agentType: 'claude-code',
  name: 'a',
  modelId: 'm1',
  apiKeyEncrypted: null,
  endpoint: null,
};

describe('executeAgentWithFallback — full body after a config switch', () => {
  test.each([
    ['another agent', { ...config, id: 2, agentType: 'codex' }],
    ['the same claude-code agent with another model', { ...config, modelId: 'm2' }],
  ])('%s → forceFullPrompt on the second run only', async (_name, switched) => {
    calls.length = 0;
    nextConfig = switched;
    await executeAgentWithFallback({
      taskId: 1,
      task: { title: 't', description: null } as never,
      transition: { role: 'implementer', outputFile: null, nextStatus: 'verify_done' },
      systemPromptContent: 's',
      context: 'c',
      language: 'ja',
      agentConfig: config,
      effectiveModelId: null,
      currentStatus: 'plan_approved',
      advanceFn: async () => ({ success: true, role: 'implementer', status: 'verify_done' }),
      devConfigFn: async () => ({ id: 1 }),
    });
    expect(calls.map((c) => c.forceFullPrompt)).toEqual([false, true]);
    expect(calls[1]!.config).toEqual(switched);
  });
});
