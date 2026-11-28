/**
 * workflow-provider-fallback.constraints.test
 *
 * A vendor going down mid-task (quota / auth) re-assigns the phase through the
 * same role routing as a normal run — role, floors and caps included — with
 * the failed provider excluded (追補5 / 修正リストD). "Constraints applied" and
 * "constraints met" are recorded separately, and when role routing itself
 * cannot answer the switch is REFUSED — never run without floors or caps.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger }));

mock.module('../ai/agent-error-classifier', () => ({
  classifyAgentError: () => ({
    retryWithFallback: true,
    provider: 'openai',
    reason: 'quota',
    rawMessage: "You've hit your usage limit",
  }),
}));
const markProviderCooldown = mock((..._a: unknown[]) => {});
mock.module('../ai/provider-cooldown', () => ({ markProviderCooldown }));
const getSmartRoute = mock((_t: number, _o: unknown) =>
  Promise.resolve({ recommendedModel: 'bare-fallback' }),
);
mock.module('../ai/smart-model-router', () => ({ getSmartRoute }));
let providerConfig: Record<string, unknown> | null = {
  id: 2,
  agentType: 'claude-code',
  name: 'Claude Code',
  apiKeyEncrypted: null,
  endpoint: null,
};
mock.module('../ai/agent-fallback', () => ({
  findAgentConfigForProvider: mock(() => Promise.resolve(providerConfig)),
  agentTypeToProvider: (t: string) => (t === 'codex' ? 'openai' : 'claude'),
}));
mock.module('./role-provider-resolver', () => ({
  inferProviderFromModelId: () => 'claude',
}));
mock.module('../ai/model-route-stability', () => ({
  invalidateStableRoute: mock(() => Promise.resolve()),
}));
let routeResult: {
  modelId: string;
  details: Record<string, unknown>;
  routingFailed?: boolean;
  constraintShortfall?: {
    kind: string;
    requiredTier: string;
    selectedTier: string;
    reason: string;
  };
} = {
  modelId: 'claude-opus-5-5',
  details: { minTier: 'premium', minTierReason: '高リスク領域' },
};
const routeModelForRole = mock((_o: unknown) => Promise.resolve(routeResult));
mock.module('./role-route-inputs', () => ({ routeModelForRole }));
mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findUnique: () => Promise.resolve({ title: 'T', description: 'd', labels: null, themeId: 3 }),
    },
  },
}));
const decisions: Array<Record<string, unknown>> = [];
mock.module('../observability/decision-trace', () => ({
  recordDecision: (input: Record<string, unknown>) => {
    decisions.push(input);
    return Promise.resolve();
  },
}));
mock.module('../ai/recovery-metrics', () => ({ recordRecoveryAttempt: () => {} }));
// Task 1588: the switch passes the budget dispatch guard; it lets every
// existing case through and stops only where a case sets it.
let guardResult: Record<string, unknown> = { proceed: true };
const guardBudgetBeforeDispatch = mock(async (_p: Record<string, unknown>) => guardResult);
mock.module('./budget-dispatch-guard', () => ({
  guardBudgetBeforeDispatch,
  BUDGET_VERIFIER_TIER_HOLD: 'budget_verifier_tier_hold',
  BUDGET_VERIFIER_TIER_HELD_CAUSE: 'budget_verifier_tier_held',
}));

const { tryProviderFallback } = await import('./workflow-provider-fallback');

const runAgent = mock((cfg: { modelId: string | null }) =>
  Promise.resolve({ success: true, output: `ran ${cfg.modelId}` }),
);

function fallback() {
  return tryProviderFallback({
    taskId: 7,
    role: 'implementer',
    currentConfig: { id: 1, agentType: 'codex', name: 'codex', modelId: 'gpt-6.1-sol' },
    firstResult: { success: false, error: "You've hit your usage limit" } as never,
    runAgent: runAgent as never,
  });
}

beforeEach(() => {
  guardResult = { proceed: true };
  guardBudgetBeforeDispatch.mockClear();
  routeModelForRole.mockClear();
  getSmartRoute.mockClear();
  runAgent.mockClear();
  decisions.length = 0;
  providerConfig = {
    id: 2,
    agentType: 'claude-code',
    name: 'Claude Code',
    apiKeyEncrypted: null,
    endpoint: null,
  };
  routeResult = {
    modelId: 'claude-opus-5-5',
    details: { minTier: 'premium', minTierReason: '高リスク領域' },
  };
});

describe('途中でのベンダー利用不能', () => {
  test('ロールの制約を保ったまま、失敗したプロバイダを除いて再割り当てする', async () => {
    const result = await fallback();
    expect(routeModelForRole).toHaveBeenCalledTimes(1);
    const call = routeModelForRole.mock.calls[0][0] as {
      taskId: number;
      role: string;
      task: { title: string; themeId: number };
      excludeProviders: string[];
    };
    expect(call.role).toBe('implementer');
    expect(call.taskId).toBe(7);
    expect(call.task.themeId).toBe(3);
    expect(call.excludeProviders).toEqual(['openai']);
    // The bare call, which dropped the floors, is not used.
    expect(getSmartRoute).not.toHaveBeenCalled();
    expect((runAgent.mock.calls[0][0] as { modelId: string }).modelId).toBe('claude-opus-5-5');
    expect(result?.success).toBe(true);
    await new Promise((r) => setTimeout(r, 10)); // the audit record is fire-and-forget
    const recorded = decisions.find((d) =>
      String(d.summary).startsWith('プロバイダフォールバック'),
    );
    expect((recorded!.input as Record<string, unknown>).constraintsApplied).toBe(true);
    expect((recorded!.input as Record<string, unknown>).constraintsMet).toBe(true);
    expect((recorded!.input as Record<string, unknown>).minTier).toBe('premium');
  });

  // The switch used to hand a Claude model to the Codex agent when no Claude
  // agent config existed — a run that can only fail or silently ignore the id.
  test('切替先のプロバイダを動かすエージェントが無ければ、今のエージェントに別系統のモデルを渡さず見送る', async () => {
    providerConfig = null;
    const result = await fallback();
    expect(runAgent).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  test('ロール経路が失敗したら、制約なしの素の SmartRouter で続行せず、切替を見送る', async () => {
    routeResult = { modelId: 'sonnet', routingFailed: true, details: { fallback: true } };
    const result = await fallback();
    expect(getSmartRoute).not.toHaveBeenCalled();
    expect(runAgent).not.toHaveBeenCalled();
    expect(result).toBeNull();
    await new Promise((r) => setTimeout(r, 10)); // the audit record is fire-and-forget
    const recorded = decisions.find((d) =>
      String(d.summary).startsWith('プロバイダフォールバック'),
    );
    expect((recorded!.input as Record<string, unknown>).constraintsApplied).toBe(false);
    expect((recorded!.input as Record<string, unknown>).refusedReason).toBe('role_routing_failed');
  });

  test('制約を渡しても下限未達なら「満たした」とは記録せず、未達を切替先の判断と記録に渡す', async () => {
    const shortfall = {
      kind: 'tier',
      requiredTier: 'premium',
      selectedTier: 'standard',
      reason: 'premium 以上が必要だが、使えるモデルの最上位は standard',
    };
    routeResult = {
      modelId: 'claude-sonnet-5-5',
      details: { minTier: 'premium', constraintShortfall: shortfall },
      constraintShortfall: shortfall,
    };
    await fallback();
    expect((runAgent.mock.calls[0][0] as { modelId: string }).modelId).toBe('claude-sonnet-5-5');
    await new Promise((r) => setTimeout(r, 10)); // the audit record is fire-and-forget
    const input = decisions.find((d) => String(d.summary).startsWith('プロバイダフォールバック'))!
      .input as Record<string, unknown>;
    expect(input.constraintsApplied).toBe(true);
    expect(input.constraintsMet).toBe(false);
    expect(input.shortfall).toEqual(shortfall);
  });

  test('除外した（失敗した）プロバイダしか候補がなければ、切替を見送る', async () => {
    routeResult = {
      modelId: 'gpt-6.1-sol',
      details: {},
      constraintShortfall: {
        kind: 'excluded_provider',
        requiredTier: 'premium',
        selectedTier: 'standard',
        reason: '除外したプロバイダ openai 以外に候補がない',
      },
    };
    const result = await fallback();
    expect(runAgent).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  test('予算の格下げで検証役が実装役を下回るなら、切替先で検証役を起動しない', async () => {
    routeResult = { modelId: 'gpt-6.1-sol', details: { capTier: 'economy' } };
    guardResult = {
      proceed: false,
      reason: 'budget_verifier_tier_hold',
      detail: 'verifier のモデル gpt-6.1-sol（standard）が実行役 gpt-6-astra（premium）を下回る',
    };
    const result = await tryProviderFallback({
      taskId: 7,
      role: 'verifier',
      currentConfig: { id: 1, agentType: 'codex', name: 'codex', modelId: 'gpt-6-astra' },
      firstResult: { success: false, error: "You've hit your usage limit" } as never,
      runAgent: runAgent as never,
    });
    expect(runAgent).not.toHaveBeenCalled();
    expect(result).toBeNull();
    expect(guardBudgetBeforeDispatch.mock.calls[0]?.[0]).toEqual({
      taskId: 7,
      role: 'verifier',
      modelId: 'gpt-6.1-sol',
      modelSource: 'routed',
      source: 'provider_reroute',
    });
    await new Promise((r) => setTimeout(r, 10)); // the audit record is fire-and-forget
    const recorded = decisions.find((d) =>
      String(d.summary).startsWith('プロバイダフォールバック'),
    );
    expect((recorded!.input as Record<string, unknown>).refusedReason).toBe(
      'budget_verifier_tier_hold',
    );
  });

  test('ガードを通れば切替先で1回起動し、通知の判断はガードに1回だけ渡る', async () => {
    await fallback();
    expect(guardBudgetBeforeDispatch).toHaveBeenCalledTimes(1);
    expect(runAgent).toHaveBeenCalledTimes(1);
  });
});
