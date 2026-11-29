/**
 * task-budget-override.routes tests
 *
 * POST /workflow/tasks/:taskId/budget-override raises (or lowers) one task's
 * budget. It is a human decision: without X-Rapitas-Source ui/operator the
 * request is refused and recorded, so an agent cannot lift its own cap
 * (受入条件1).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
let applyResult: Record<string, unknown> = {
  ok: true,
  taskId: 5,
  budgetUsd: 120,
  previousBudgetUsd: 40,
  source: 'ui',
  resumed: true,
  stillDowngraded: false,
};
const applyTaskBudgetOverride = mock(
  async (_taskId: number, _input: Record<string, unknown>) => applyResult,
);
mock.module('../../../services/workflow/task-budget-override', () => ({
  applyTaskBudgetOverride,
  readTaskBudgetOverride: async () => null,
  TASK_BUDGET_OVERRIDE_CAUSE: 'task_budget_override',
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => {});
mock.module('../../../services/workflow/transition-recorder', () => ({ recordTransition }));

const { default: routes } = await import('./task-budget-override.routes');

const REASON = '上位モデルで検証をやり直すため';
const post = (
  body: unknown,
  headers: Record<string, string> = { 'x-rapitas-source': 'ui' },
  taskId = '5',
) =>
  routes.handle(
    new Request(`http://localhost/workflow/tasks/${taskId}/budget-override`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  applyTaskBudgetOverride.mockClear();
  recordTransition.mockClear();
  applyResult = {
    ok: true,
    taskId: 5,
    budgetUsd: 120,
    previousBudgetUsd: 40,
    source: 'ui',
    resumed: true,
    stillDowngraded: false,
  };
});

describe('POST /workflow/tasks/:taskId/budget-override', () => {
  test('with the ui header records the budget, reason and source', async () => {
    const res = await post({ budgetUsd: 120, reason: REASON });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, ...applyResult });
    expect(applyTaskBudgetOverride).toHaveBeenCalledWith(5, {
      budgetUsd: 120,
      reason: REASON,
      source: 'ui',
      actorLabel: 'ユーザー操作',
    });
  });

  test('the operator header is recorded as operator', async () => {
    await post({ budgetUsd: 120, reason: REASON }, { 'x-rapitas-source': 'operator' });
    expect(applyTaskBudgetOverride.mock.calls[0]?.[1]).toMatchObject({
      source: 'operator',
      actorLabel: 'オペレーター代理',
    });
  });

  test('without the header it is refused with 403 and the attempt is recorded', async () => {
    const res = await post({ budgetUsd: 120, reason: REASON }, {});
    expect(res.status).toBe(403);
    expect(applyTaskBudgetOverride).not.toHaveBeenCalled();
    expect(recordTransition.mock.calls[0]?.[0]).toMatchObject({
      taskId: 5,
      cause: 'task_budget_override_blocked',
      invariantViolation: true,
    });
  });

  test('an agent-like source is refused too', async () => {
    for (const source of ['agent', 'rapi', 'constructor']) {
      const res = await post({ budgetUsd: 120, reason: REASON }, { 'x-rapitas-source': source });
      expect(res.status).toBe(403);
    }
    expect(applyTaskBudgetOverride).not.toHaveBeenCalled();
  });

  test('an invalid task id is 400', async () => {
    expect((await post({ budgetUsd: 120, reason: REASON }, undefined, 'abc')).status).toBe(400);
  });

  test('a budget that is not a positive finite number is 400', async () => {
    for (const budgetUsd of [0, -5, '120', null, 1e400]) {
      expect((await post({ budgetUsd, reason: REASON })).status).toBe(400);
    }
    expect(applyTaskBudgetOverride).not.toHaveBeenCalled();
  });

  test('a reason under 10 characters (after trimming) is 400', async () => {
    expect((await post({ budgetUsd: 120, reason: '   短い理由   ' })).status).toBe(400);
    expect((await post({ budgetUsd: 120 })).status).toBe(400);
    expect(applyTaskBudgetOverride).not.toHaveBeenCalled();
  });

  test('a missing task is 404 and a failed write is 500', async () => {
    applyResult = { ok: false, reason: 'not_found' };
    expect((await post({ budgetUsd: 120, reason: REASON })).status).toBe(404);
    applyResult = { ok: false, reason: 'write_failed' };
    expect((await post({ budgetUsd: 120, reason: REASON })).status).toBe(500);
  });
});
