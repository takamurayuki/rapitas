/**
 * Tests for the pure aggregation of per-execution usage (task 1717).
 */
import { describe, expect, test } from 'bun:test';
import {
  aggregateUsage,
  distribution,
  judgeCumulative,
  summarizePrompts,
  type UsageRow,
} from './implementer-token-usage-aggregate';

const FROM = new Date('2026-11-27T00:00:00Z');
const TO = new Date('2026-12-04T00:00:00Z');

/** ISO time `minutes` after the start of the window (negative = before it). */
function at(minutes: number): string {
  return new Date(FROM.getTime() + minutes * 60_000).toISOString();
}

function row(id: number, over: Partial<UsageRow> = {}): UsageRow {
  return {
    id,
    taskId: id,
    themeId: 1,
    role: 'implementer',
    agentType: 'claude-code',
    modelName: 'claude-sonnet-5-5',
    claudeSessionId: null,
    status: 'completed',
    createdAt: at(id),
    startedAt: at(id),
    completedAt: at(id + 1),
    llmCallCount: 10,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadInputTokens: 100,
    cacheCreationInputTokens: 1,
    toolProfile: null,
    ...over,
  };
}

const NO_USAGE = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
};

/** `pairs` adjacent pairs of one session; the last `drops` of them go down. */
function chains(pairs: number, drops: number): UsageRow[] {
  return Array.from({ length: pairs }, (_, i) => {
    const second = i >= pairs - drops ? 50 : 150;
    return [
      row(i * 2 + 1, { claudeSessionId: `s${i}`, cacheReadInputTokens: 100 }),
      row(i * 2 + 2, { claudeSessionId: `s${i}`, cacheReadInputTokens: second }),
    ];
  }).flat();
}

describe('distribution', () => {
  test('returns null median and p90 for no values', () => {
    expect(distribution([])).toEqual({ count: 0, median: null, p90: null });
  });

  test('uses the single value as median', () => {
    expect(distribution([7])).toEqual({ count: 1, median: 7, p90: null });
  });

  test('averages the two middle values of an even sample', () => {
    expect(distribution([4, 1, 3, 2]).median).toBe(2.5);
  });

  test('withholds p90 below 10 values and uses nearest rank from 10', () => {
    expect(distribution([1, 2, 3, 4, 5, 6, 7, 8, 9]).p90).toBeNull();
    expect(distribution([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]).p90).toBe(9);
  });

  test('drops null values', () => {
    expect(distribution([null, 5, null])).toEqual({ count: 1, median: 5, p90: null });
  });
});

describe('judgeCumulative', () => {
  test('stays undetermined at 19 pairs and decides at 20', () => {
    expect(judgeCumulative(chains(19, 0)).get('claude-code')?.verdict).toBe('undetermined');
    expect(judgeCumulative(chains(20, 0)).get('claude-code')?.verdict).toBe('cumulative');
  });

  test('treats exactly 90% non-decreasing pairs as cumulative', () => {
    expect(judgeCumulative(chains(20, 2)).get('claude-code')).toEqual({
      pairs: 20,
      nonDecreasing: 18,
      verdict: 'cumulative',
    });
    expect(judgeCumulative(chains(20, 3)).get('claude-code')?.verdict).toBe('not-confirmed');
  });

  test('counts an equal value as non-decreasing', () => {
    const rows = [row(1, { claudeSessionId: 's' }), row(2, { claudeSessionId: 's' })];
    expect(judgeCumulative(rows).get('claude-code')?.nonDecreasing).toBe(1);
  });
});

describe('aggregateUsage', () => {
  test('subtracts a row that started before the window and skips an unrecorded one', () => {
    const rows = [
      ...chains(20, 0).map((r) => ({ ...r, id: r.id + 100 })),
      row(1, { claudeSessionId: 'x', createdAt: at(-60), startedAt: at(-60) }),
      row(2, { claudeSessionId: 'x', ...NO_USAGE }),
      row(3, { claudeSessionId: 'x', cacheReadInputTokens: 180 }),
    ];

    const result = aggregateUsage(rows, { from: FROM, to: TO });

    const third = result.targets.find((r) => r.id === 3);
    expect(third?.cacheIncrement).toBe(80);
    expect(third?.cacheSelected).toBe(80);
    expect(result.targets.some((r) => r.id === 1)).toBe(false);
    expect(result.usageUnrecorded).toBe(1);
  });

  test('keeps the row value when the executor is not confirmed cumulative', () => {
    const rows = [
      row(1, { claudeSessionId: 's' }),
      row(2, { claudeSessionId: 's', cacheReadInputTokens: 180 }),
    ];
    const result = aggregateUsage(rows, { from: FROM, to: TO });
    expect(result.targets[1]).toMatchObject({ cacheRow: 180, cacheIncrement: 80 });
    expect(result.targets[1].cacheSelected).toBe(180);
  });

  test('starts a new chain on a drop and keeps rows without a session id whole', () => {
    const rows = [
      ...chains(20, 0).map((r) => ({ ...r, id: r.id + 100 })),
      row(1, { claudeSessionId: 'x', cacheReadInputTokens: 500 }),
      row(2, { claudeSessionId: 'x', cacheReadInputTokens: 40 }),
      row(3, { cacheReadInputTokens: 70 }),
    ];
    const byId = new Map(
      aggregateUsage(rows, { from: FROM, to: TO }).targets.map((r) => [r.id, r]),
    );
    expect(byId.get(2)?.cacheSelected).toBe(40);
    expect(byId.get(3)?.cacheSelected).toBe(70);
  });

  test('accounts for every row in the window as a target or an exclusion', () => {
    const rows = [
      row(1),
      row(2, { status: 'running' }),
      row(3, { status: 'pending' }),
      row(4, { role: 'auto_verifier' }),
      row(5, { startedAt: null }),
      row(6, { createdAt: at(-10), startedAt: at(-10) }),
    ];

    const result = aggregateUsage(rows, { from: FROM, to: TO });

    expect(result.windowCount).toBe(5);
    expect(result.excluded).toEqual({ unfinished: 2, otherRole: 1, noStart: 1 });
    expect(result.targets.map((r) => r.id)).toEqual([1]);
    expect(result.top.map((r) => r.id)).toEqual([1]);
  });

  test('ranks at most 20 rows by cache reads, ties by id, without unrecorded rows', () => {
    const rows = Array.from({ length: 22 }, (_, i) =>
      row(i + 1, { cacheReadInputTokens: i < 2 ? 999 : i }),
    );
    const result = aggregateUsage([...rows, row(30, NO_USAGE)], { from: FROM, to: TO });
    expect(result.top).toHaveLength(20);
    expect(result.top.slice(0, 3).map((r) => r.id)).toEqual([1, 2, 22]);
    expect(result.top.some((r) => r.id === 30)).toBe(false);
  });

  test('marks turns unrecorded for codex and for counts below 1', () => {
    const rows = [
      row(1, { agentType: 'codex', llmCallCount: 4 }),
      row(2, { llmCallCount: 0 }),
      row(3, { llmCallCount: 1 }),
    ];
    const result = aggregateUsage(rows, { from: FROM, to: TO });
    expect(result.targets.map((r) => r.turns)).toEqual([null, null, 1]);
    expect(result.turnsUnrecorded).toBe(2);
    expect(result.codexLowCalls).toEqual({ total: 1, atMostFive: 1 });
    const codex = result.groups.find((g) => g.agentType === 'codex');
    expect(codex?.turns).toEqual({ count: 0, median: null, p90: null });
  });

  test('flags rework only for a strictly earlier run of the same task and role', () => {
    const rows = [
      row(1, { taskId: 9, createdAt: at(-30), startedAt: at(-30) }),
      row(2, { taskId: 9 }),
      row(3, { taskId: 9, role: 'verifier' }),
      row(4, { taskId: 8, startedAt: at(4) }),
      row(5, { taskId: 8, startedAt: at(4) }),
    ];
    const result = aggregateUsage(rows, { from: FROM, to: TO });
    expect(result.targets.map((r) => [r.id, r.isRework])).toEqual([
      [2, true],
      [3, false],
      [4, false],
      [5, false],
    ]);
  });

  test('does not treat a row without an executor as an earlier run or as rework', () => {
    const rows = [
      row(1, { taskId: 9, role: 'verifier', agentType: null }),
      row(2, { taskId: 9, role: 'verifier' }),
      row(3, { taskId: 9, role: 'verifier', agentType: null }),
    ];
    const result = aggregateUsage(rows, { from: FROM, to: TO });
    expect(result.targets.map((r) => r.isRework)).toEqual([false, false, false]);
    expect(result.rework.runs).toBe(0);
  });

  test('sums tool categories over recorded runs only', () => {
    const toolProfile = {
      total: 3,
      byCategory: { read: 1, search: 0, command: 2, edit: 0, other: 0 },
      totalReads: 1,
      distinctFiles: 1,
      repeatReads: 0,
      identicalRepeatReads: 0,
      truncated: false,
      corruptLines: 0,
    };
    const result = aggregateUsage([row(1, { toolProfile }), row(2)], { from: FROM, to: TO });
    expect(result.toolTotals).toEqual([
      { role: 'implementer', runs: 1, read: 1, search: 0, command: 2, edit: 0, other: 0 },
    ]);
  });

  test('handles an empty input', () => {
    const result = aggregateUsage([], { from: FROM, to: TO });
    expect(result).toMatchObject({ windowCount: 0, targets: [], groups: [], top: [] });
  });
});

describe('summarizePrompts', () => {
  const stored = [
    '## システム指示',
    '役割の設定',
    '## 出力言語',
    '日本語',
    '## 起票の振り分け',
    '{"originTaskId":7}',
  ].join('\n');

  test('counts unmeasurable commands as excluded', () => {
    const result = summarizePrompts([
      { agentType: 'claude-code', command: 'ad hoc instruction' },
      { agentType: 'claude-code', command: stored },
    ]);
    expect(result.excluded + result.groups.reduce((sum, g) => sum + g.count, 0)).toBe(2);
    expect(result.excluded).toBeGreaterThanOrEqual(1);
  });

  test('returns nothing for no prompts', () => {
    expect(summarizePrompts([])).toEqual({ excluded: 0, groups: [] });
  });
});
