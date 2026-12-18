// @vitest-environment node
/**
 * ScreenMockViewer.browser-entry.test
 *
 * Runs ScreenMockViewer.browser.test in a child vitest with a swapped GITHUB_ACTIONS, to pin that its
 * top-level beforeAll and describe.skipIf follow the skip branch. It needs no Chromium: the child
 * uses a probe loader that only records the launch.
 */
import { describe, it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const req = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '../../..');
const VITEST = path.join(path.dirname(req.resolve('vitest/package.json')), 'vitest.mjs');
const TARGET = 'src/components/workflow/ScreenMockViewer.browser.test.ts';

interface Report {
  testResults: { assertionResults: { ancestorTitles: string[]; status: string }[] }[];
}

async function runTarget(githubActions: string | undefined) {
  const dir = mkdtempSync(path.join(tmpdir(), 'screen-mock-entry-'));
  const marker = path.join(dir, 'launched');
  const report = path.join(dir, 'report.json');
  const env: NodeJS.ProcessEnv = { ...process.env, RAPITAS_BROWSER_ENTRY_PROBE: marker };
  delete env.RAPITAS_SKIP_BROWSER_TESTS;
  delete env.GITHUB_ACTIONS;
  if (githubActions !== undefined) env.GITHUB_ACTIONS = githubActions;
  try {
    const exitCode = await new Promise<unknown>((resolve) => {
      execFile(
        process.execPath,
        [VITEST, 'run', TARGET, '--reporter=json', `--outputFile=${report}`],
        { cwd: ROOT, env, timeout: 100_000 },
        (error) => resolve(error ? error.code : 0),
      );
    });
    const statuses = (JSON.parse(readFileSync(report, 'utf8')) as Report).testResults
      .flatMap((file) => file.assertionResults)
      .filter((t) => t.ancestorTitles.includes('ScreenMockViewer in a real browser'))
      .map((t) => t.status);
    return { exitCode, launched: existsSync(marker), statuses };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('entry points of ScreenMockViewer.browser.test', () => {
  it('neither prepares the browser nor runs the suite when GITHUB_ACTIONS is true', async () => {
    const run = await runTarget('true');
    expect(run.launched).toBe(false);
    expect(run.statuses.length).toBeGreaterThan(0);
    expect(new Set(run.statuses)).toEqual(new Set(['skipped']));
    expect(run.exitCode).toBe(0);
  }, 120_000);

  it.each([
    { label: 'unset', value: undefined },
    { label: 'false', value: 'false' },
  ])(
    'prepares the browser and runs the suite when GITHUB_ACTIONS is $label',
    async ({ value }) => {
      const run = await runTarget(value);
      expect(run.launched).toBe(true);
      expect(run.statuses.length).toBeGreaterThan(0);
      // The probe browser has no page, so every test that really runs fails.
      expect(new Set(run.statuses)).toEqual(new Set(['failed']));
    },
    120_000,
  );
});
