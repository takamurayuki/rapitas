// @vitest-environment node
/**
 * browser-test-skip.test
 *
 * Table of the skip decision, plus a check that both real-browser suites take it from there.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { shouldSkipBrowserTests } from './browser-test-skip';

const WORKFLOW = path.resolve(__dirname, '../components/workflow');

describe('shouldSkipBrowserTests', () => {
  it('runs when the environment is empty', () => {
    expect(shouldSkipBrowserTests({})).toBe(false);
  });

  it('runs when only RAPITAS_SKIP_BROWSER_TESTS=1 is set', () => {
    expect(shouldSkipBrowserTests({ RAPITAS_SKIP_BROWSER_TESTS: '1' })).toBe(false);
  });

  it('skips on GitHub Actions', () => {
    expect(shouldSkipBrowserTests({ GITHUB_ACTIONS: 'true' })).toBe(true);
  });

  it('skips on GitHub Actions even with the old variable set', () => {
    expect(
      shouldSkipBrowserTests({ GITHUB_ACTIONS: 'true', RAPITAS_SKIP_BROWSER_TESTS: '1' }),
    ).toBe(true);
  });

  it.each(['false', '', 'TRUE'])('runs when GITHUB_ACTIONS is not "true" (%j)', (value) => {
    expect(shouldSkipBrowserTests({ GITHUB_ACTIONS: value })).toBe(false);
  });
});

// The suites are skipped on GitHub Actions, so their sources are the only thing CI can check.
describe('wiring of the real-browser suites', () => {
  it.each(['ScreenMockViewer.browser.test.ts', 'ScreenMockComments.browser.test.ts'])(
    '%s takes its skip decision from shouldSkipBrowserTests',
    (file) => {
      const source = readFileSync(path.join(WORKFLOW, file), 'utf8');
      expect(source).toContain('shouldSkipBrowserTests(process.env)');
      expect(source).not.toContain('RAPITAS_SKIP_BROWSER_TESTS');
    },
  );
});
