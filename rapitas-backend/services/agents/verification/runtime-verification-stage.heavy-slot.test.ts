/**
 * runtime-verification-stage.heavy-slot.test
 *
 * Task 1553 R1: the runtime check (launch, browser check, lease release) is
 * a heavy check. While one task's runtime runs, another task's tsc
 * (`runCmd({heavy:true})`) must wait; the runtime itself starts only after
 * the slot is granted, so slot waiting never eats its own time limits.
 *
 * Task 1805: a run with no runtime to check must not queue for the slot.
 *
 * Run this file on its own: bun's mock.module is process-global and this
 * file replaces runtime-smoke, runtime-config and the logger.
 */
import { describe, test, expect, mock, beforeEach, afterAll } from 'bun:test';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

let running = 0;
let peak = 0;
let runtimeStartedAt = 0;
let resolveRuntime: (() => void) | null = null;
let throwRuntime = false;
const RUNTIME_RESULT = { name: 'runtime', ran: true, ok: true, errorCount: 0, details: 'ok' };
const FAILED_RESULT = { name: 'runtime', ran: true, ok: false, errorCount: 1, details: 'ng' };
let smokeResult: typeof RUNTIME_RESULT | null = RUNTIME_RESULT;
let smokeCalls = 0;
type Loaded = { config?: object; error?: string } | null;
let loadConfig: () => Promise<Loaded> = async () => ({ config: {} });
let configReads = 0;
let configArgs: unknown = null;
const originalRuntimeFlag = process.env.RAPITAS_RUNTIME_VERIFY;

/** Stand-in for the real smoke check; resolves when the test says so. */
async function fakeRuntimeSmokeCheck() {
  runtimeStartedAt = Date.now();
  smokeCalls++;
  if (throwRuntime) throw new Error('launch exploded');
  running++;
  peak = Math.max(peak, running);
  await new Promise<void>((r) => {
    resolveRuntime = r;
  });
  running--;
  return smokeResult;
}

// Mirror every runtime-smoke export the stage can reach.
mock.module('./runtime-smoke', () => ({
  runRuntimeSmokeCheck: fakeRuntimeSmokeCheck,
  evaluateSmokeFindings: () => ({ ok: true, findings: [] }),
}));

// Mirror every runtime-config value export.
mock.module('./runtime-smoke/runtime-config', () => ({
  RUNTIME_CONFIG_FILENAME: 'rapitas.runtime.json',
  substitutePort: (template: string) => template,
  parseRuntimeConfig: () => ({}),
  loadRuntimeConfig: async () => null,
  resolveRuntimeConfig: (opts: unknown) => {
    configReads++;
    configArgs = opts;
    return loadConfig();
  },
  resolveThemeWorkingDirectory: async () => null,
  taskRequiresFeatureEntries: async () => false,
  getTaskThemeRuntimeConfigJson: async () => null,
  setTaskThemeRuntimeConfigJson: async () => {},
}));

const { runRuntimeVerificationStage } = await import('./runtime-verification-stage');
const { runCmd } = await import('./verify-command-runner');
const { acquireHeavyCheckSlot, heavyCheckSlotStats, resetHeavyCheckSlotForTests } =
  await import('./heavy-check-slot');

/** A fake tsc that counts toward `running` while alive. */
function fakeTscSpawn() {
  return (): ChildProcess => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    running++;
    peak = Math.max(peak, running);
    setTimeout(() => {
      running--;
      child.emit('close', 0);
    }, 10);
    return child as unknown as ChildProcess;
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  delete process.env.RAPITAS_VERIFY_HEAVY_CONCURRENCY;
  resetHeavyCheckSlotForTests();
  running = 0;
  peak = 0;
  resolveRuntime = null;
  throwRuntime = false;
  smokeResult = RUNTIME_RESULT;
  smokeCalls = 0;
  configReads = 0;
  loadConfig = async () => ({ config: {} });
  delete process.env.RAPITAS_RUNTIME_VERIFY;
});

afterAll(() => {
  if (originalRuntimeFlag === undefined) delete process.env.RAPITAS_RUNTIME_VERIFY;
  else process.env.RAPITAS_RUNTIME_VERIFY = originalRuntimeFlag;
  resetHeavyCheckSlotForTests();
  mock.restore();
});

describe('runtime check holds the heavy slot (task 1553 R1)', () => {
  test("another task's tsc waits while a runtime check runs (max 1 at a time)", async () => {
    const stage = runRuntimeVerificationStage('C:/wt-a', 1);
    await wait(10);
    let tscStarted = false;
    const spawn = fakeTscSpawn();
    const tsc = runCmd('tsc', 'C:/wt-b', {
      heavy: true,
      spawn: (c, o) => {
        tscStarted = true;
        return spawn(c, o);
      },
    });
    await wait(30);
    expect(tscStarted).toBe(false);
    resolveRuntime!();
    expect(await stage).toEqual(RUNTIME_RESULT);
    expect((await tsc).code).toBe(0);
    expect(tscStarted).toBe(true);
    expect(peak).toBe(1);
    expect(heavyCheckSlotStats()).toEqual({ active: 0, waiting: 0 });
  });

  test('control: the bare smoke check (pre-fix stage) overlaps a heavy tsc (max 2)', async () => {
    const bare = fakeRuntimeSmokeCheck();
    await wait(5);
    await runCmd('tsc', 'C:/wt-b', { heavy: true, spawn: fakeTscSpawn() });
    resolveRuntime!();
    await bare;
    expect(peak).toBe(2);
  });

  test('the runtime check starts only after a held slot is released', async () => {
    const holder = await acquireHeavyCheckSlot('tsc of another task');
    const releasedAt = Date.now() + 50;
    setTimeout(holder, 50);
    const stage = runRuntimeVerificationStage('C:/wt-a', 2);
    await wait(80);
    expect(runtimeStartedAt).toBeGreaterThanOrEqual(releasedAt - 5);
    resolveRuntime!();
    await stage;
  });

  test('a throwing runtime check frees the slot and still reports unverifiable', async () => {
    throwRuntime = true;
    const res = await runRuntimeVerificationStage('C:/wt-a', 3);
    expect(res).toMatchObject({ name: 'runtime', ran: false, unverifiable: true });
    expect(heavyCheckSlotStats()).toEqual({ active: 0, waiting: 0 });
  });
});

describe('no runtime to check never queues for the slot (task 1805)', () => {
  /** The stage's result while another task holds the slot, or 'blocked'. */
  async function whileSlotHeld() {
    const release = await acquireHeavyCheckSlot('tsc of another task');
    try {
      return await Promise.race([
        runRuntimeVerificationStage('C:/wt-a', 4),
        wait(500).then(() => 'blocked' as const),
      ]);
    } finally {
      release();
    }
  }

  test('a project without a runtime config returns null at once', async () => {
    loadConfig = async () => null;
    expect(await whileSlotHeld()).toBeNull();
    expect(smokeCalls).toBe(0);
  });

  test('RAPITAS_RUNTIME_VERIFY=0 returns null without reading the config', async () => {
    process.env.RAPITAS_RUNTIME_VERIFY = '0';
    expect(await whileSlotHeld()).toBeNull();
    expect(configReads).toBe(0);
    expect(smokeCalls).toBe(0);
  });

  const applicable: Array<[string, () => Promise<Loaded>]> = [
    ['a config', async () => ({ config: {} })],
    ['a broken config', async () => ({ error: 'bad json' })],
    [
      'an unreadable config',
      async () => {
        throw new Error('db down');
      },
    ],
  ];
  for (const [label, load] of applicable) {
    for (const result of [RUNTIME_RESULT, FAILED_RESULT]) {
      test(`${label} waits for the slot and returns ok=${result.ok} unchanged`, async () => {
        loadConfig = load;
        smokeResult = result;
        const release = await acquireHeavyCheckSlot('tsc of another task');
        const stage = runRuntimeVerificationStage('C:/wt-a', 5);
        await wait(30);
        expect(smokeCalls).toBe(0);
        expect(configArgs).toEqual({ workdir: 'C:/wt-a', taskId: 5 });
        release();
        await wait(10);
        resolveRuntime!();
        expect(await stage).toEqual(result);
        expect(heavyCheckSlotStats()).toEqual({ active: 0, waiting: 0 });
      });
    }
  }

  test('a config removed during the wait follows the check itself (null)', async () => {
    const release = await acquireHeavyCheckSlot('tsc of another task');
    const stage = runRuntimeVerificationStage('C:/wt-a', 6);
    await wait(30);
    // Judged applicable, still queued; the config disappears before the check re-reads it.
    expect(configReads).toBe(1);
    expect(smokeCalls).toBe(0);
    loadConfig = async () => null;
    smokeResult = null;
    release();
    await wait(10);
    resolveRuntime!();
    expect(await stage).toBeNull();
    expect(smokeCalls).toBe(1);
  });
});
