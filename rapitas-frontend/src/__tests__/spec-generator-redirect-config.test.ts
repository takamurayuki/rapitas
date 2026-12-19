// @vitest-environment node
/**
 * spec-generator-redirect-config.test
 *
 * The spec generator screen was renamed; bookmarks of the old URL must keep
 * working wherever Next serves the app. The static desktop export cannot use
 * redirects() and is out of scope.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

// NOTE: The one old-name literal the product keeps is the redirect source.
const RULE = {
  source: '/claude-md-generator',
  destination: '/spec-generator',
  permanent: false,
};

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('RAPITAS_RUNTIME_PREVIEW', 'false');
  vi.stubEnv('TAURI_BUILD', 'false');
  vi.stubEnv('PORT', '');
});
afterEach(() => vi.unstubAllEnvs());

test('redirects the old generator URL to /spec-generator', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  const config = (await import('../../next.config')).default;
  expect(await config.redirects?.()).toEqual([RULE]);
});

test('keeps the redirect under the desktop dev server', async () => {
  vi.stubEnv('TAURI_BUILD', 'true');
  vi.stubEnv('NODE_ENV', 'development');
  const config = (await import('../../next.config')).default;
  expect(await config.redirects?.()).toEqual([RULE]);
});

test('defines no redirects for the static export', async () => {
  vi.stubEnv('TAURI_BUILD', 'true');
  vi.stubEnv('NODE_ENV', 'production');
  const config = (await import('../../next.config')).default;
  expect(config.output).toBe('export');
  expect(config.redirects).toBeUndefined();
});
