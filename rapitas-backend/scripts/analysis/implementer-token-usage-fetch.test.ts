/**
 * Tests for paging and completeness checks of the HTTP reads (task 1717).
 */
import { describe, expect, test } from 'bun:test';
import {
  fetchLogs,
  fetchPrompts,
  fetchUsage,
  type FetchLike,
} from './implementer-token-usage-fetch';

const FROM = new Date('2026-11-13T00:00:00Z');
const TO = new Date('2026-12-04T00:00:00Z');
const BASE = 'http://test';

/** Fetch stub answering each request with the next body. */
function stub(bodies: unknown[], status = 200): FetchLike & { urls: string[] } {
  const urls: string[] = [];
  const fn = async (url: string) => {
    urls.push(url);
    const body = bodies[Math.min(urls.length - 1, bodies.length - 1)];
    return { ok: status < 400, status, json: async () => body };
  };
  return Object.assign(fn, { urls });
}

function execution(id: number) {
  return {
    id,
    taskId: 1,
    themeId: 1,
    role: 'implementer',
    agentType: 'claude-code',
    modelName: null,
    claudeSessionId: null,
    status: 'completed',
    createdAt: '2026-12-01T00:00:00.000Z',
    startedAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    llmCallCount: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    toolProfile: null,
  };
}

function page(ids: number[], total: number, nextAfterId: number | null) {
  return {
    success: true,
    recordingSince: '2026-12-02T15:28:00.000Z',
    total,
    nextAfterId,
    executions: ids.map(execution),
  };
}

describe('fetchUsage', () => {
  test('follows the cursor until it is null', async () => {
    const fetchFn = stub([page([1, 2], 3, 2), page([3], 3, null)]);
    const result = await fetchUsage(BASE, FROM, TO, fetchFn);
    expect(result.rows.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(result.recordingSince).toBe('2026-12-02T15:28:00.000Z');
    expect(fetchFn.urls[1]).toContain('afterId=2');
  });

  test('accepts an empty window', async () => {
    expect((await fetchUsage(BASE, FROM, TO, stub([page([], 0, null)]))).rows).toEqual([]);
  });

  test('fails when duplicates hide missing rows', async () => {
    const fetchFn = stub([page([1, 2], 3, 2), page([2], 3, null)]);
    await expect(fetchUsage(BASE, FROM, TO, fetchFn)).rejects.toThrow('3');
  });

  test('fails when the cursor does not advance', async () => {
    const fetchFn = stub([page([1], 3, 1), page([1], 3, 1)]);
    await expect(fetchUsage(BASE, FROM, TO, fetchFn)).rejects.toThrow('cursor');
  });

  test('fails on a 404, an unsuccessful body and a missing field', async () => {
    await expect(fetchUsage(BASE, FROM, TO, stub([{}], 404))).rejects.toThrow('404');
    await expect(fetchUsage(BASE, FROM, TO, stub([{ success: false }]))).rejects.toThrow();
    const { cacheReadInputTokens: _omitted, ...partial } = execution(1);
    const body = { ...page([], 1, null), executions: [partial] };
    await expect(fetchUsage(BASE, FROM, TO, stub([body]))).rejects.toThrow('cacheReadInputTokens');
  });
});

describe('fetchLogs', () => {
  const entry = (n: number) => ({ sequenceNumber: n, logChunk: `c${n}` });

  test('pages by offset up to the total', async () => {
    const fetchFn = stub([
      { success: true, total: 2, logs: [entry(0)] },
      { success: true, total: 2, logs: [entry(1)] },
    ]);
    expect(await fetchLogs(BASE, 5, fetchFn)).toHaveLength(2);
    expect(fetchFn.urls[1]).toContain('offset=1');
  });

  test('fails when a page is empty before the total is reached', async () => {
    const fetchFn = stub([{ success: true, total: 2, logs: [] }]);
    await expect(fetchLogs(BASE, 5, fetchFn)).rejects.toThrow();
  });

  test('fails on an unsuccessful body', async () => {
    await expect(fetchLogs(BASE, 5, stub([{ success: false }]))).rejects.toThrow();
  });
});

describe('fetchPrompts', () => {
  const run = (id: number, minute: number) => ({
    id,
    startedAt: new Date(Date.parse('2026-12-01T00:00:00Z') + minute * 60_000).toISOString(),
    command: `c${id}`,
  });
  const agents = [{ id: 1, agentType: 'claude-code' }];

  test('pages back with endDate and removes duplicates', async () => {
    const first = Array.from({ length: 50 }, (_, i) => run(100 - i, 100 - i));
    const fetchFn = stub([
      agents,
      { recentExecutions: first },
      { recentExecutions: [run(51, 51), run(50, 50)] },
    ]);
    const result = await fetchPrompts(BASE, FROM, TO, fetchFn);
    expect(result).toHaveLength(51);
    expect(fetchFn.urls[2]).toContain(encodeURIComponent(run(51, 51).startedAt));
  });

  test('keeps only runs that started inside the window', async () => {
    const old = { id: 1, startedAt: '2026-01-01T00:00:00.000Z', command: 'old' };
    const none = { id: 2, startedAt: null, command: 'none' };
    const fetchFn = stub([agents, { recentExecutions: [old, none, run(3, 0)] }]);
    expect((await fetchPrompts(BASE, FROM, TO, fetchFn)).map((r) => r.command)).toEqual(['c3']);
  });

  test('fails when a full page brings no new run', async () => {
    const same = Array.from({ length: 50 }, (_, i) => run(i + 1, 0));
    const fetchFn = stub([agents, { recentExecutions: same }]);
    await expect(fetchPrompts(BASE, FROM, TO, fetchFn)).rejects.toThrow();
  });

  test('fails on an error body returned with status 200', async () => {
    const fetchFn = stub([agents, { error: 'Failed to fetch agent detail metrics' }]);
    await expect(fetchPrompts(BASE, FROM, TO, fetchFn)).rejects.toThrow();
  });
});
