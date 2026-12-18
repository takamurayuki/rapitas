/**
 * browser-test-skip
 *
 * The one place that decides whether the real-Chromium test suites are skipped. It does not
 * prepare the browser: each suite does that itself and fails when it cannot.
 */

/**
 * Decides whether a real-browser suite is skipped in the given environment.
 *
 * @param env - Environment variables to judge / 判定する環境変数
 * @returns true when the suite must be skipped / スキップする場合は true
 */
export function shouldSkipBrowserTests(env: Record<string, string | undefined>): boolean {
  return env.GITHUB_ACTIONS === 'true';
}
