/**
 * server-timeouts
 *
 * The HTTP server's idle timeout, the SSE keepalive that must stay inside it and
 * the requests exempted from it.
 */

/** Bun server idle timeout in seconds; closes sockets left in CLOSE_WAIT. */
export const SERVER_IDLE_TIMEOUT_S = 30;

/**
 * SSE ping interval. It must stay well inside the idle timeout: a stream that
 * writes nothing for SERVER_IDLE_TIMEOUT_S is closed by Bun as idle.
 *
 * NOTE: This was 60 s against the 30 s idle timeout, so every SSE stream was
 * closed once a minute and every window reconnected. With four app windows the
 * reconnects and their fallback polling crowded the browser's six connections
 * to :3001, and plain fetches timed out (2026-11-22).
 */
export const SSE_PING_INTERVAL_MS = 15_000;

/** The document-package window, whose answer takes minutes (see the service). */
export const GENERATE_CLAUDE_MD_PATH = '/spec-generator/generate-claude-md';

/** The specification review window; its model call can outlast the timeout. */
export const REVIEW_SPEC_PATH = '/claude-md/review-spec';

// NOTE: Every other window keeps SERVER_IDLE_TIMEOUT_S, which releases
// CLOSE_WAIT sockets. Add a path here only when its answer must survive a model
// call longer than that.
const LONG_RUNNING_PATHS: ReadonlySet<string> = new Set([
  GENERATE_CLAUDE_MD_PATH,
  REVIEW_SPEC_PATH,
]);

// NOTE: Task 2153 — the self-verification status GET holds its answer for up to
// 100 s (`?waitSeconds=`, see verification-status-wait.ts), longer than the 30 s
// idle timeout. Anchored on both ends so only `run-verification/<runId|latest>`
// of a numeric task id is exempt.
const VERIFICATION_STATUS_GET_PATH = /^\/workflow\/tasks\/\d+\/run-verification\/[^/]+$/;

/**
 * Whether a request must not be cut by the server's idle timeout.
 *
 * @param method - HTTP method / HTTP メソッド
 * @param url - Absolute request URL / 要求の絶対 URL
 * @returns True for the long-running windows only / 長時間の窓口のみ true
 */
export function isLongRunningRequest(method: string, url: string): boolean {
  const pathname = new URL(url).pathname;
  if (method === 'POST') return LONG_RUNNING_PATHS.has(pathname);
  return method === 'GET' && VERIFICATION_STATUS_GET_PATH.test(pathname);
}
