/**
 * usage-aggregate-core.test
 *
 * Pure classification and aggregation of the weekly usage report.
 */
import { describe, test, expect } from 'bun:test';
import { aggregateUsage, classifyProvider, classifyRole } from './usage-aggregate-core';
import type { UsageRow } from './usage-aggregate-types';

const NOW = new Date('2026-12-02T12:00:00');
const H = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * H);
const ZERO = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
};

function row(over: Partial<UsageRow> = {}): UsageRow {
  return {
    command: 'execute',
    status: 'completed',
    output: null,
    modelName: 'claude-sonnet-5-5',
    startedAt: at(1),
    completedAt: at(0.5),
    executionTimeMs: 1000,
    tokensUsed: 0,
    inputTokens: 10,
    outputTokens: 5,
    cacheReadInputTokens: 3,
    cacheCreationInputTokens: 2,
    sessionMode: 'workflow-implementer',
    agentType: null,
    ...over,
  };
}
const seat = (seatId: string | undefined, juror: string) =>
  row({
    command: 'adversarial-review',
    output: JSON.stringify({ seatId, juror }),
    modelName: 'gpt-6-astra',
    sessionMode: 'workflow-implementer',
  });

describe('classifyRole', () => {
  test('workflow modes map to the five roles', () => {
    for (const r of ['researcher', 'planner', 'implementer', 'verifier', 'auto_verifier']) {
      expect(classifyRole(row({ sessionMode: `workflow-${r}` }))).toBe(r);
    }
  });
  test('missing mode is unknown', () => {
    expect(classifyRole(row({ sessionMode: null }))).toBe('unknown');
  });
  test('review seat rows take the seat, never the session mode', () => {
    expect(classifyRole(seat('reviewer-1', 'chatgpt:x'))).toBe('review:reviewer-1');
    expect(classifyRole(seat('verifier', 'chatgpt:x'))).toBe('review:verifier');
  });
  test('unreadable seat or invalid JSON is review:unknown', () => {
    expect(classifyRole(seat(undefined, 'chatgpt:x'))).toBe('review:unknown');
    expect(classifyRole(row({ command: 'adversarial-review', output: '{bad' }))).toBe(
      'review:unknown',
    );
    expect(classifyRole(row({ command: 'adversarial-review', output: null }))).toBe(
      'review:unknown',
    );
  });
});

describe('classifyProvider', () => {
  test('model names', () => {
    expect(classifyProvider(row({ modelName: 'gpt-6-astra' }))).toBe('openai');
    expect(classifyProvider(row({ modelName: 'gpt-6.1-sol' }))).toBe('openai');
    expect(classifyProvider(row({ modelName: 'claude-opus-5-5' }))).toBe('claude');
    expect(classifyProvider(row({ modelName: 'gemini-3-pro' }))).toBe('gemini');
  });
  test('falls back to agentType, then unknown', () => {
    expect(classifyProvider(row({ modelName: null, agentType: 'codex' }))).toBe('openai');
    expect(classifyProvider(row({ modelName: null, agentType: null }))).toBe('unknown');
  });
  test('review seat rows prefer the juror prefix', () => {
    expect(classifyProvider(seat('reviewer-1', 'chatgpt:gpt-6-astra'))).toBe('openai');
    expect(classifyProvider(seat('reviewer-2', 'claude:opus'))).toBe('claude');
    expect(classifyProvider(seat('verifier', 'gemini:g'))).toBe('gemini');
  });
  test('seat row with unparsable output falls back to the model name', () => {
    const r = row({ command: 'adversarial-review', output: 'x', modelName: 'gpt-6-astra' });
    expect(classifyProvider(r)).toBe('openai');
  });
});

describe('aggregateUsage', () => {
  test('sums counts, duration and the four token columns per role/model/provider', () => {
    const rep = aggregateUsage([row(), row({ executionTimeMs: 500 })], NOW);
    expect(rep.rows).toHaveLength(1);
    expect(rep.rows[0]).toMatchObject({
      role: 'implementer',
      model: 'claude-sonnet-5-5',
      provider: 'claude',
      executionCount: 2,
      recordedExecutionCount: 2,
      totalDurationMs: 1500,
      inputTokens: 20,
      outputTokens: 10,
      cacheCreationTokens: 4,
      cacheReadTokens: 6,
    });
    expect(rep.totals.executionCount).toBe(2);
  });

  test('all-zero completed rows are unrecorded for openai, zeroTokenCount otherwise', () => {
    const rep = aggregateUsage(
      [
        row({ ...ZERO, modelName: 'gpt-6-astra' }),
        row({ ...ZERO, modelName: 'claude-sonnet-5-5' }),
      ],
      NOW,
    );
    const openai = rep.rows.find((r) => r.provider === 'openai')!;
    const claude = rep.rows.find((r) => r.provider === 'claude')!;
    expect(openai.unrecordedExecutionCount).toBe(1);
    expect(openai.zeroTokenCount).toBe(0);
    expect(openai.recordedExecutionCount).toBe(0);
    expect(claude.zeroTokenCount).toBe(1);
    expect(claude.unrecordedExecutionCount).toBe(0);
  });

  test('tokensUsed alone keeps a row recorded', () => {
    const rep = aggregateUsage([row({ ...ZERO, tokensUsed: 9, modelName: 'gpt-6-astra' })], NOW);
    expect(rep.rows[0].unrecordedExecutionCount).toBe(0);
    expect(rep.rows[0].recordedExecutionCount).toBe(1);
  });

  test('failed, cancelled and running zero rows are never unrecorded', () => {
    const rep = aggregateUsage(
      ['failed', 'cancelled', 'running'].map((status) =>
        row({ ...ZERO, modelName: 'gpt-6-astra', status }),
      ),
      NOW,
    );
    const g = rep.rows[0];
    expect(g.unrecordedExecutionCount).toBe(0);
    expect(g.zeroTokenCount).toBe(0);
    expect(g.nonCompletedExecutionCount).toBe(3);
  });

  test('unknown role / provider counts', () => {
    const rep = aggregateUsage([row({ sessionMode: null, modelName: null, agentType: null })], NOW);
    expect(rep.unknown).toEqual({ roleCount: 1, providerCount: 1 });
    expect(rep.rows[0].model).toBe('unknown');
  });

  test('7-day boundary: exactly 7 days ago is included, older / future / no start are not', () => {
    const rep = aggregateUsage(
      [
        row({ startedAt: at(168) }),
        row({ startedAt: at(168.01) }),
        row({ startedAt: new Date(NOW.getTime() + 1000) }),
        row({ startedAt: null }),
      ],
      NOW,
    );
    expect(rep.totals.executionCount).toBe(1);
  });

  test('duration falls back to completedAt - startedAt, then 0', () => {
    const rep = aggregateUsage(
      [
        row({
          executionTimeMs: null,
          startedAt: at(2),
          completedAt: at(1.5),
          modelName: 'a-model',
        }),
        row({ executionTimeMs: null, completedAt: null, modelName: 'b-model' }),
      ],
      NOW,
    );
    expect(rep.rows.find((r) => r.model === 'a-model')!.totalDurationMs).toBe(H / 2);
    expect(rep.rows.find((r) => r.model === 'b-model')!.totalDurationMs).toBe(0);
  });

  test('sliding 1h / 5h windows', () => {
    // Runs at 10h, 9.5h, 6h, 3h ago; every row is 20 tokens / 1000 ms.
    const rep = aggregateUsage(
      [10, 9.5, 6, 3].map((h) => row({ startedAt: at(h) })),
      NOW,
    );
    const g = rep.rows[0];
    expect(g.hourlyMax1h).toEqual({ executionCount: 2, durationMs: 2000, tokens: 40 });
    // The 5h window starting at 10h holds 10h, 9.5h and 6h (4h later).
    expect(g.maxWindow5h).toEqual({ executionCount: 3, durationMs: 3000, tokens: 60 });
  });

  test('window end is exclusive', () => {
    const rep = aggregateUsage([row({ startedAt: at(6) }), row({ startedAt: at(1) })], NOW);
    expect(rep.rows[0].maxWindow5h.executionCount).toBe(1);
  });

  test('daily max counts per local calendar day', () => {
    const day = (d: number, h: number) => new Date(2026, 11, d, h, 0, 0);
    const rep = aggregateUsage(
      [day(1, 1), day(1, 2), day(1, 3), day(2, 4)].map((startedAt) => row({ startedAt })),
      NOW,
    );
    expect(rep.rows[0].dailyMax).toEqual({ executionCount: 3, durationMs: 3000, tokens: 60 });
  });

  test('review seat rows are separate rows from the verifier they judged', () => {
    const rep = aggregateUsage(
      [row({ sessionMode: 'workflow-verifier' }), seat('reviewer-1', 'chatgpt:gpt-6-astra')],
      NOW,
    );
    expect(rep.rows.map((r) => r.role).sort()).toEqual(['review:reviewer-1', 'verifier']);
  });

  test('empty input yields zeroed totals', () => {
    const rep = aggregateUsage([], NOW);
    expect(rep.rows).toEqual([]);
    expect(rep.totals.executionCount).toBe(0);
    expect(rep.totals.hourlyMax1h).toEqual({ executionCount: 0, durationMs: 0, tokens: 0 });
    expect(rep.windowDays).toBe(7);
  });
});
