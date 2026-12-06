// Run this file on its own: bun's mock.module is process-global and this file
// replaces runtime-smoke and runtime-config.
import { afterAll, expect, mock, test } from 'bun:test';
let smokeCalls = 0;
let configFailure: Error | null = null;
mock.module('./runtime-smoke', () => ({
  runRuntimeSmokeCheck: async () => {
    smokeCalls++;
    throw new Error('config/launch failed before harness try');
  },
}));
// Mirror every runtime-config value export; the real one would read the DB.
mock.module('./runtime-smoke/runtime-config', () => ({
  RUNTIME_CONFIG_FILENAME: 'rapitas.runtime.json',
  substitutePort: (template: string) => template,
  parseRuntimeConfig: () => ({}),
  loadRuntimeConfig: async () => null,
  resolveRuntimeConfig: async () => {
    if (configFailure) throw configFailure;
    return { config: {} };
  },
  resolveThemeWorkingDirectory: async () => null,
  taskRequiresFeatureEntries: async () => false,
  getTaskThemeRuntimeConfigJson: async () => null,
  setTaskThemeRuntimeConfigJson: async () => {},
}));
// The verification gate may run with the runtime switched off.
const originalRuntimeFlag = process.env.RAPITAS_RUNTIME_VERIFY;
delete process.env.RAPITAS_RUNTIME_VERIFY;
afterAll(() => {
  if (originalRuntimeFlag !== undefined) process.env.RAPITAS_RUNTIME_VERIFY = originalRuntimeFlag;
  mock.restore();
});
const { runRuntimeVerificationStage } = await import('./runtime-verification-stage');
test('outer runtime failure cannot disappear from verification evidence', async () => {
  expect(await runRuntimeVerificationStage('/worktree', 895)).toMatchObject({
    name: 'runtime',
    ran: false,
    ok: false,
    unverifiable: true,
    details: 'Runtime verification unavailable: config/launch failed before harness try',
  });
});

test('a failing applicability read still runs the runtime check', async () => {
  configFailure = new Error('db down');
  const before = smokeCalls;
  const check = await runRuntimeVerificationStage('/worktree', 1805);
  expect(smokeCalls).toBe(before + 1);
  expect(check).toMatchObject({ name: 'runtime', ok: false, unverifiable: true });
});
