/**
 * runtime-verification-stage.scope.test
 *
 * A change that cannot reach the launched app must not launch it: the smoke
 * started the frontend dev server and a browser (~1 min, several cores) for a
 * backend-only task, on every verify and every bounce (2026-12-07).
 */
// Run this file on its own: bun's mock.module is process-global and this file
// replaces runtime-smoke and runtime-config.
import { afterAll, expect, mock, test } from 'bun:test';
let smokeCalls = 0;
mock.module('./runtime-smoke', () => ({
  runRuntimeSmokeCheck: async () => {
    smokeCalls++;
    return { name: 'runtime', ran: true, ok: true, errorCount: 0, details: 'ok' };
  },
}));
// Mirror every runtime-config value export; the real one would read the DB.
mock.module('./runtime-smoke/runtime-config', () => ({
  RUNTIME_CONFIG_FILENAME: 'rapitas.runtime.json',
  substitutePort: (template: string) => template,
  parseRuntimeConfig: () => ({}),
  loadRuntimeConfig: async () => null,
  resolveRuntimeConfig: async () => ({
    config: { start: 'cd rapitas-frontend && npm run dev:runtime -- -p {port}' },
  }),
  resolveThemeWorkingDirectory: async () => null,
  taskRequiresFeatureEntries: async () => false,
  getTaskThemeRuntimeConfigJson: async () => null,
  setTaskThemeRuntimeConfigJson: async () => {},
}));
const originalRuntimeFlag = process.env.RAPITAS_RUNTIME_VERIFY;
delete process.env.RAPITAS_RUNTIME_VERIFY;
afterAll(() => {
  if (originalRuntimeFlag !== undefined) process.env.RAPITAS_RUNTIME_VERIFY = originalRuntimeFlag;
  mock.restore();
});
const { runRuntimeVerificationStage } = await import('./runtime-verification-stage');

test('a backend-only change skips the launch', async () => {
  const before = smokeCalls;
  const check = await runRuntimeVerificationStage('/worktree', 1841, [
    'rapitas-backend/services/agents/session-cost-totals.ts',
  ]);
  expect(check).toBeNull();
  expect(smokeCalls).toBe(before);
});

test('a frontend change still launches the app', async () => {
  const before = smokeCalls;
  const check = await runRuntimeVerificationStage('/worktree', 1, [
    'rapitas-frontend/src/app/page.tsx',
  ]);
  expect(smokeCalls).toBe(before + 1);
  expect(check).toMatchObject({ name: 'runtime', ok: true });
});

test('without the changed files the app is launched as before', async () => {
  const before = smokeCalls;
  await runRuntimeVerificationStage('/worktree', 1);
  expect(smokeCalls).toBe(before + 1);
});
