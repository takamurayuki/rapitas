/**
 * role-route-inputs.alias テスト
 *
 * 役割ごとの選定結果が正式名で返ることのケース表（タスク1748）。固定の仕組み
 * (model-route-stability) は実物を使い、ルーター・timeline・DB を差し替える。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const warn = mock((_fields: Record<string, unknown>, _message?: string) => {});
const logger = { info: () => {}, error: () => {}, warn, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));

const stubModel = () => ({
  findMany: () => Promise.resolve([]),
  findFirst: () => Promise.resolve(null),
  findUnique: () => Promise.resolve(null),
  count: () => Promise.resolve(0),
  groupBy: () => Promise.resolve([]),
});
mock.module('../../config/database', () => ({
  prisma: new Proxy({}, { get: () => stubModel() }),
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('./role-provider-resolver', () => ({
  resolveRoleProviderPreferences: () => Promise.resolve({}),
  inferProviderFromModelId: mock(() => null),
}));
mock.module('./task-budget', () => ({
  resolveTaskBudgetCap: () => Promise.resolve(null),
  resolveTaskBudgetUsd: () => Promise.resolve({ budgetUsd: 25, source: 'env' as const }),
  taskBudgetHardMultiple: () => 2,
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: () => Promise.resolve(null) }));

type Row = { correlationId?: string; payload: unknown; createdAt: Date };
let rows: Row[] = [];
mock.module('../memory/timeline', () => ({
  appendEvent: async (event: { correlationId?: string; payload: unknown }) => {
    rows.push({ ...event, createdAt: new Date() });
    return { id: rows.length };
  },
  queryEvents: async (options: { correlationId?: string }) => {
    const events = rows.filter((r) => r.correlationId === options.correlationId).reverse();
    return { events, total: events.length, limit: 50, offset: 0 };
  },
  deleteEvents: async () => 0,
}));

let routerModel = 'sonnet';
let routerFails = false;
const getSmartRoute = mock(async () => {
  if (routerFails) throw new Error('routing exploded');
  // standard meets the implementer's floor and ceiling, so the pin is reused.
  return { recommendedModel: routerModel, recommendedTier: 'standard' };
});
mock.module('../ai/smart-model-router', () => ({ getSmartRoute }));

const { routeModelForRole } = await import('./role-route-inputs');
const { _resetStableRouteCache } = await import('../ai/model-route-stability');

const TASK = { title: 'Rename a label', description: null, labels: '[]', themeId: null };
const route = () => routeModelForRole({ taskId: 9, role: 'implementer', task: TASK });
const learned = (alias: string, model: string): void => {
  rows.push({
    correlationId: `claude_alias_${alias}`,
    payload: { alias, model },
    createdAt: new Date(),
  });
};

beforeEach(() => {
  rows = [];
  routerModel = 'sonnet';
  routerFails = false;
  warn.mockClear();
  getSmartRoute.mockClear();
  _resetStableRouteCache();
});

describe('役割の選定は Claude Code に正式な名前を渡す', () => {
  test.each([
    ['Sonnet が選ばれた', 'claude-sonnet-5-5', null, 'claude-sonnet-5-5'],
    ['Opus が選ばれた', 'claude-opus-5-5', null, 'claude-opus-5-5'],
    ['Sonnet の別名で対応あり', 'sonnet', 'claude-sonnet-5-5', 'claude-sonnet-5-5'],
    ['Opus の別名で対応あり', 'opus', 'claude-opus-5-5', 'claude-opus-5-5'],
  ])('%s', async (_label, returned, mapped, expected) => {
    routerModel = returned;
    if (mapped) learned(returned, mapped);
    const r = await route();
    expect(r.modelId).toBe(expected);
    expect(r.details.model).toBe(expected);
    expect(r.details.requestedModel).toBe(returned === expected ? undefined : returned);
  });

  test('別名しか返さず対応が無ければ、別名で渡して理由をログに残す', async () => {
    const r = await route();
    expect(r.modelId).toBe('sonnet');
    expect(warn.mock.calls.map((c) => c[0]?.reason)).toContain('no-mapping');
  });

  test('固定済みの別名も、対応があれば正式名で渡る', async () => {
    expect((await route()).modelId).toBe('sonnet');
    learned('sonnet', 'claude-sonnet-5-5');
    expect((await route()).modelId).toBe('claude-sonnet-5-5');
    // The second call must have been served from the pin, not re-routed.
    expect(getSmartRoute).toHaveBeenCalledTimes(1);
  });

  test('選定に失敗した別名も解決し、routingFailed は残る', async () => {
    routerFails = true;
    learned('sonnet', 'claude-sonnet-5-5');
    const r = await route();
    expect(r.modelId).toBe('claude-sonnet-5-5');
    expect(r.routingFailed).toBe(true);
    expect(r.details.fallback).toBe(true);
  });

  test('Claude 以外のモデルは変えない', async () => {
    routerModel = 'gpt-6-astra';
    const r = await route();
    expect(r.modelId).toBe('gpt-6-astra');
    expect(r.details.requestedModel).toBeUndefined();
  });
});
