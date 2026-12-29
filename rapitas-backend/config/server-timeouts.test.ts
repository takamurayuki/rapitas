/**
 * server-timeouts tests
 *
 * Pins the relation between the server's idle timeout and the SSE keepalive.
 */
import { describe, expect, it } from 'bun:test';
import {
  SERVER_IDLE_TIMEOUT_S,
  SSE_PING_INTERVAL_MS,
  isLongRunningRequest,
} from './server-timeouts';

// 2026-11-22: the ping ran every 60 s against a 30 s idle timeout, so Bun
// closed every SSE stream as idle and every window reconnected once a minute;
// the reconnects and their fallback polling crowded the browser's six
// connections to :3001 and plain fetches timed out
// ("[taskCacheStore] fetchUpdates error … signal is aborted without reason").
describe('SSE keepalive vs server idle timeout', () => {
  it('pings well inside the idle timeout, so an SSE stream is never idle', () => {
    expect(SSE_PING_INTERVAL_MS * 1.5).toBeLessThanOrEqual(SERVER_IDLE_TIMEOUT_S * 1000);
  });

  it('keeps the idle timeout that releases CLOSE_WAIT sockets', () => {
    expect(SERVER_IDLE_TIMEOUT_S).toBeGreaterThan(0);
  });
});

// Task 2153: the self-verification GET holds its answer for up to ~100 s, longer
// than the 30 s idle timeout, so these two paths — and only these — are exempt.
describe('exempts only the verification status GET paths', () => {
  const url = (path: string) => `http://127.0.0.1:3001${path}`;

  it('exempts GET run-verification/:runId and run-verification/latest', () => {
    expect(isLongRunningRequest('GET', url('/workflow/tasks/2153/run-verification/latest'))).toBe(
      true,
    );
    expect(
      isLongRunningRequest(
        'GET',
        url('/workflow/tasks/2153/run-verification/abc-123?waitSeconds=90'),
      ),
    ).toBe(true);
  });

  it('does not exempt other GETs, other methods or look-alike paths', () => {
    for (const [method, path] of [
      ['GET', '/workflow/tasks/2153/run-verification'],
      ['GET', '/workflow/tasks/2153/run-verification/a/b'],
      ['GET', '/workflow/tasks/abc/run-verification/latest'],
      ['GET', '/x/workflow/tasks/2153/run-verification/latest'],
      ['GET', '/workflow/tasks/2153/files'],
      ['GET', '/spec-generator/generate-claude-md'],
      ['POST', '/workflow/tasks/2153/run-verification/latest'],
      ['POST', '/workflow/tasks/2153/run-verification'],
    ] as const) {
      expect(isLongRunningRequest(method, url(path))).toBe(false);
    }
  });

  it('keeps the two existing POST windows exempt', () => {
    expect(isLongRunningRequest('POST', url('/spec-generator/generate-claude-md'))).toBe(true);
    expect(isLongRunningRequest('POST', url('/claude-md/review-spec'))).toBe(true);
  });
});
