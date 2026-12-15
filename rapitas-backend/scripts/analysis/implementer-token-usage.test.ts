/**
 * Tests for the analysis CLI: argument parsing, window and printed tables (task 1717).
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { main, parseArgs } from './implementer-token-usage';
import type { FetchLike } from './implementer-token-usage-fetch';

const TO = '2026-12-04T00:00:00.000Z';

const execution = {
  id: 7,
  taskId: 3,
  themeId: 1,
  role: 'implementer',
  agentType: 'claude-code',
  modelName: 'claude-sonnet-5-5',
  claudeSessionId: null,
  status: 'completed',
  createdAt: '2026-12-03T00:00:00.000Z',
  startedAt: '2026-12-03T00:00:00.000Z',
  completedAt: '2026-12-03T00:10:00.000Z',
  llmCallCount: 4,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadInputTokens: 1234,
  cacheCreationInputTokens: 1,
  toolProfile: null,
};

/** Stub backend that records the requested URLs. */
function backend(urls: string[]): FetchLike {
  return async (url) => {
    urls.push(url);
    const path = new URL(url).pathname;
    let body: unknown = [];
    if (path === '/agent-metrics/execution-usage') {
      const recordingSince = '2026-12-02T15:28:00.000Z';
      body = {
        success: true,
        total: 1,
        nextAfterId: null,
        recordingSince,
        executions: [execution],
      };
    } else if (path === '/agents/executions/7/logs') {
      const logs = [{ sequenceNumber: 0, logChunk: '[Tool: Bash] $ cat secret-name.ts\n' }];
      body = { success: true, total: 1, logs };
    }
    return { ok: true, status: 200, json: async () => body };
  };
}

describe('parseArgs', () => {
  test('defaults to the local backend and 7 days', () => {
    const result = parseArgs([]);
    expect(result.baseUrl).toBe('http://127.0.0.1:3001');
    expect(result.days).toBe(7);
  });

  test('reads every option', () => {
    const result = parseArgs(['--base-url', 'http://x:1', '--days', '2', '--to', TO]);
    expect(result).toEqual({ baseUrl: 'http://x:1', days: 2, to: new Date(TO) });
  });

  test('rejects an option given without a value instead of using the default', () => {
    expect(() => parseArgs(['--days'])).toThrow('--days needs a value');
    expect(() => parseArgs(['--to'])).toThrow('--to needs a value');
    expect(() => parseArgs(['--base-url', '--days', '2'])).toThrow('--base-url needs a value');
  });

  test('rejects zero days and an unreadable time', () => {
    expect(() => parseArgs(['--days', '0'])).toThrow('positive integer');
    expect(() => parseArgs(['--to', 'yesterday'])).toThrow('ISO date time');
  });
});

describe('main', () => {
  const log = spyOn(console, 'log');
  afterEach(() => log.mockReset());

  test('prints the window and top run, and fetches 14 days before the window', async () => {
    log.mockImplementation(() => {});
    const urls: string[] = [];

    await main(['--days', '2', '--to', TO], backend(urls));

    const output = log.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(urls[0]).toContain('from=2026-11-18T00:00:00.000Z');
    expect(output).toContain('期間: 2026-12-02T00:00:00.000Z から 2026-12-04T00:00:00.000Z');
    expect(output).toContain('期間内 1 = 対象 1 + 除外 0');
    expect(output).toContain('| 7 | 3 | implementer | claude-sonnet-5-5 | 1,234 | 4 | ログ |');
    expect(output).not.toContain('secret-name');
  });

  test('fails instead of printing counts when the backend rejects a read', async () => {
    log.mockImplementation(() => {});
    const broken: FetchLike = async () => ({ ok: false, status: 500, json: async () => ({}) });

    await expect(main(['--to', TO], broken)).rejects.toThrow('HTTP 500');
    expect(log.mock.calls).toHaveLength(0);
  });
});
