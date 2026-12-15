/**
 * role-route-inputs.first-route テスト
 *
 * 実装役が複雑度にかかわらず標準のモデルから始まり、記録された実測で能力不足が
 * 確かめられたときだけ上位に上がることを、実物の routeModelForRole →
 * getStableSmartRoute → getSmartRoute を通して固定する（タスク1757）。
 * 差し替えるのは DB・timeline・各プロバイダのプローブだけ。
 */
import { describe, test, expect, mock, beforeEach, afterAll } from 'bun:test';
import type { DiscoveredModel, Provider } from '../ai/model-discovery/types';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger, logger: noopLogger }));

let complexity = 20;
let priority = 'medium';
let retryCount = 0;
let preferred: Provider = 'claude';
let budgetState: Record<string, unknown> | null = null;
let implementerRuns: Array<{ modelName: string; createdAt: Date }> = [];
const IMPLEMENTER_SESSION_ID = 71;
const OTHER_SESSION_ID = 72;
type SessionSelect = { where?: { mode?: string } };

const stubModel = () => ({
  findMany: () => Promise.resolve([]),
  findFirst: () => Promise.resolve(null),
  findUnique: () => Promise.resolve(null),
  count: () => Promise.resolve(0),
  groupBy: () => Promise.resolve([]),
});
mock.module('../../config/database', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === 'task') {
          return {
            ...stubModel(),
            findUnique: async () => ({ complexityScore: complexity, title: 'T', priority }),
          };
        }
        // NOTE: Executions are read through the task's session ids, not the
        // session relation (c060c23ee). The implementer's session is the one
        // resolved with mode 'workflow-implementer'.
        if (name === 'developerModeConfig') {
          return {
            ...stubModel(),
            findUnique: async (args: { select?: { agentSessions?: SessionSelect } }) => {
              const sessions = args?.select?.agentSessions;
              if (!sessions) return null;
              const implementer = sessions.where?.mode === 'workflow-implementer';
              const id = implementer ? IMPLEMENTER_SESSION_ID : OTHER_SESSION_ID;
              return { agentSessions: [{ id }] };
            },
          };
        }
        if (name === 'agentExecution') {
          return {
            ...stubModel(),
            findMany: async (args: { where?: { sessionId?: { in?: number[] } } }) =>
              args?.where?.sessionId?.in?.includes(IMPLEMENTER_SESSION_ID) ? implementerRuns : [],
          };
        }
        return stubModel();
      },
    },
  ),
  ensureDatabaseConnection: () => Promise.resolve(),
}));

type Row = { eventType: string; correlationId?: string; payload: unknown; createdAt: Date };
let rows: Row[] = [];
mock.module('../memory/timeline', () => ({
  appendEvent: async (event: { eventType: string; correlationId?: string; payload: unknown }) => {
    rows.push({ ...event, createdAt: new Date() });
    return { id: rows.length };
  },
  queryEvents: async (options: { eventType?: string; correlationId?: string }) => {
    const events = rows
      .filter((r) => r.eventType === options.eventType && r.correlationId === options.correlationId)
      .reverse();
    return { events, total: events.length, limit: 100, offset: 0 };
  },
  deleteEvents: async () => 0,
}));

mock.module('./role-provider-resolver', () => ({
  resolveRoleProviderPreferences: () => Promise.resolve({ preferredProvider: preferred }),
  inferProviderFromModelId: mock(() => null),
}));
mock.module('./task-budget', () => ({
  resolveTaskBudgetCap: () => Promise.resolve(budgetState),
  resolveTaskBudgetUsd: () => Promise.resolve({ budgetUsd: 25, source: 'env' as const }),
  taskBudgetHardMultiple: () => 2,
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: () => Promise.resolve(null) }));
mock.module('./workflow-queue', () => ({
  WorkflowQueueService: {
    getInstance: () => ({
      findByTaskId: async () => ({ retryCount, errorMessage: 'no code changes were made' }),
    }),
  },
}));
mock.module('../observability/decision-trace', () => ({
  recordDecision: () => Promise.resolve(),
}));

const { classifyTier, inferCostPer1k } = await import('../ai/model-discovery/tier-classifier');
const REPORTED: Record<Provider, string[]> = {
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  openai: ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna'],
  gemini: [],
  ollama: [],
};
function probeFor(provider: Provider) {
  return () => {
    const models: DiscoveredModel[] = REPORTED[provider].map((id) => {
      const tier = classifyTier(id);
      return {
        id,
        provider,
        tier,
        costPer1kTokens: inferCostPer1k(id, tier),
        source: 'cli-alias',
      };
    });
    return Promise.resolve({ provider, available: models.length > 0, models });
  };
}
mock.module('../ai/model-discovery/probes/claude-probe', () => ({
  probeClaude: probeFor('claude'),
}));
mock.module('../ai/model-discovery/probes/openai-probe', () => ({
  probeOpenAi: probeFor('openai'),
}));
mock.module('../ai/model-discovery/probes/gemini-probe', () => ({
  probeGemini: probeFor('gemini'),
}));
mock.module('../ai/model-discovery/probes/ollama-probe', () => ({
  probeOllama: probeFor('ollama'),
}));

const { routeModelForRole } = await import('./role-route-inputs');
const { _resetStableRouteCache } = await import('../ai/model-route-stability');
const { invalidateModelDiscoveryCache } = await import('../ai/model-discovery');
const { __resetCooldowns } = await import('../ai/provider-cooldown');

const TASK = { title: 'Rename a label', description: null, labels: '[]', themeId: null };
const RISKY = {
  ...TASK,
  title: 'prisma schema の認証と決済を変える',
  description: 'security auth payment migration',
};
const route = (task = TASK) => routeModelForRole({ taskId: 9, role: 'implementer', task });

const pins = () =>
  rows
    .filter((r) => r.eventType === 'model_route_pin')
    .map((r) => (r.payload as { decision: { reason: string } }).decision.reason);

const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 0, minute));
const measure = (minute: number, check: Record<string, unknown>): void => {
  rows.push({
    eventType: 'verification_measured',
    correlationId: 'task-9',
    createdAt: at(minute),
    payload: {
      measuredAt: at(minute).toISOString(),
      result: {
        changedFiles: ['src/a.ts', 'src/a.test.ts'],
        checks: [{ ran: true, ok: false, details: '', ...check }],
      },
    },
  });
};
/** Two measured standard runs with the same failing check. */
const stuck = (check: Record<string, unknown>): void => {
  implementerRuns = [
    { modelName: 'claude-sonnet-5-5', createdAt: at(10) },
    { modelName: 'claude-sonnet-5-5', createdAt: at(0) },
  ];
  measure(1, check);
  measure(11, check);
};
const TYPECHECK = { name: 'typecheck', errorCount: 3 };

const predictiveRisk = process.env.RAPITAS_RISK_FLOOR_PREDICTIVE;
const restoreEnv = () => {
  if (predictiveRisk === undefined) delete process.env.RAPITAS_RISK_FLOOR_PREDICTIVE;
  else process.env.RAPITAS_RISK_FLOOR_PREDICTIVE = predictiveRisk;
};
afterAll(restoreEnv);

beforeEach(() => {
  restoreEnv();
  complexity = 20;
  priority = 'medium';
  retryCount = 0;
  preferred = 'claude';
  budgetState = null;
  implementerRuns = [];
  rows = [];
  _resetStableRouteCache();
  invalidateModelDiscoveryCache();
  __resetCooldowns();
});

describe('実装役の最初の経路は標準', () => {
  test.each([
    [20, 'claude', 'claude-sonnet-5-5'],
    [50, 'claude', 'claude-sonnet-5-5'],
    [90, 'claude', 'claude-sonnet-5-5'],
    [20, 'openai', 'gpt-6.1-sol'],
    [50, 'openai', 'gpt-6.1-sol'],
    [90, 'openai', 'gpt-6.1-sol'],
  ] as const)('複雑度 %i・%s', async (score, provider, model) => {
    complexity = score;
    preferred = provider;
    const r = await route();
    expect(r.details.fallback).toBeUndefined();
    expect(r.modelId).toBe(model);
    expect(r.details.tier).toBe('standard');
  });

  test('高複雑度・urgent・再試行・高リスク・予測リスクでも標準で、理由に方針が残る', async () => {
    complexity = 90;
    priority = 'urgent';
    retryCount = 2;
    process.env.RAPITAS_RISK_FLOOR_PREDICTIVE = '1';
    const r = await route(RISKY);
    expect(r.details.riskHigh).toBe(true);
    expect(r.details.tier).toBe('standard');
    expect(pins().at(-1)).toContain('implementer は標準から始める方針');
  });
});

describe('実測で能力不足が確かめられたら上位に上げ、根拠を経路の記録に残す', () => {
  test.each([[20], [90]])('複雑度 %i: 型の検査の失敗件数が減らない', async (score) => {
    complexity = score;
    stuck(TYPECHECK);
    const r = await route();
    expect(r.modelId).toBe('claude-opus-5-5');
    expect(r.details.tier).toBe('premium');
    expect(pins().at(-1)).toContain('typecheck');
    expect(pins().at(-1)).toContain('3→3');
  });

  test('同じテストファイルが2回の実装をまたいで失敗', async () => {
    stuck({ name: 'test', errorCount: 1, failureFiles: ['src/a.test.ts'] });
    expect((await route()).details.tier).toBe('premium');
    expect(pins().at(-1)).toContain('test.failureFiles [src/a.test.ts]→[src/a.test.ts]');
  });

  test('格上げ中でも予算上限は効き、適用しないことを理由に残す', async () => {
    complexity = 90;
    stuck(TYPECHECK);
    budgetState = { spentUsd: 41, budgetUsd: 40, capTier: 'standard', reason: 'タスク予算超過' };
    expect((await route()).details.tier).toBe('standard');
    expect(pins().at(-1)).toContain('3→3');
    expect(pins().at(-1)).toContain('予算上限により premium は適用しない');
  });

  test('理由に方針が無い古い固定は使わず、選び直す', async () => {
    rows.push({
      eventType: 'model_route_pin',
      correlationId: 'route_9_implementer',
      createdAt: new Date(),
      payload: {
        role: 'implementer',
        minTier: 'standard',
        capTier: null,
        hardCapTier: 'standard',
        decision: {
          recommendedModel: 'claude-sonnet-5',
          recommendedTier: 'standard',
          reason: '複雑度90（高）のためpremiumモデルを推奨',
        },
      },
    });
    expect((await route()).modelId).toBe('claude-sonnet-5-5');
    expect(pins().at(-1)).toContain('implementer は標準から始める方針');
  });
});
