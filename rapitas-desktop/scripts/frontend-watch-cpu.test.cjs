'use strict';
/**
 * frontend-watch-cpu.test
 *
 * Pins the CPU-spin watchdog: one sample every 150 s, recycle after four in a
 * row (10 minutes, as before, with fewer wake-ups — task 1580).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CPU_SPIN_DEFAULTS,
  cpuSpinConfig,
  initialCpuSpin,
  nextCpuSpin,
  createWatchdogTick,
} = require('./frontend-watch/index.cjs');

const devSource = fs.readFileSync(path.join(__dirname, 'dev.js'), 'utf8');
const cfg = CPU_SPIN_DEFAULTS;
const START = 0;
const T0 = cfg.minUptimeMs;

test('samples every 150 seconds and needs four breaches', () => {
  assert.equal(cfg.intervalMs, 150_000);
  assert.equal(cfg.breaches, 4);
  assert.equal(cfg.pct, 60);
  assert.equal(cfg.minUptimeMs, 10 * 60 * 1000);
  assert.deepEqual(cpuSpinConfig({}), cfg);
});

test('keeps the two environment overrides', () => {
  const over = cpuSpinConfig({
    RAPITAS_FRONTEND_CPU_SPIN_PCT: '80',
    RAPITAS_FRONTEND_CPU_SPIN_BREACHES: '7',
  });
  assert.equal(over.pct, 80);
  assert.equal(over.breaches, 7);
  assert.equal(over.intervalMs, 150_000);
});

/** Feed per-interval usage percentages (null = sampling failed). */
const run = (percentages) => {
  let state = initialCpuSpin();
  let cpuSeconds = 0;
  return percentages.map((pct, i) => {
    cpuSeconds += ((pct ?? 0) / 100) * (cfg.intervalMs / 1000);
    const decision = nextCpuSpin(state, {
      now: T0 + i * cfg.intervalMs,
      startedAt: START,
      cpuSeconds: pct === null ? null : cpuSeconds,
    });
    state = decision.state;
    return decision.action;
  });
};

test('three breaches do not recycle, the fourth does', () => {
  // The first sample is only the baseline.
  assert.deepEqual(run([90, 90, 90, 90]), ['none', 'none', 'none', 'none']);
  assert.deepEqual(run([90, 90, 90, 90, 90]).at(-1), 'restart');
});

test('exactly the threshold counts', () => {
  assert.equal(run([60, 60, 60, 60, 60]).at(-1), 'restart');
});

for (const name of ['RAPITAS_FRONTEND_CPU_SPIN_PCT', 'RAPITAS_FRONTEND_CPU_SPIN_BREACHES']) {
  test(`数値でない ${name} では旧実装と同様に再起動しない`, () => {
    const invalid = cpuSpinConfig({ [name]: 'invalid' });
    const decision = nextCpuSpin(
      { breaches: 3, last: { cpuSeconds: 0, at: T0 } },
      { now: T0 + cfg.intervalMs, startedAt: START, cpuSeconds: 150 },
      invalid,
    );
    assert.equal(decision.action, 'none');
    if (name === 'RAPITAS_FRONTEND_CPU_SPIN_PCT') {
      assert.equal(decision.state.breaches, 0);
    }
  });
}

test('one calm sample resets the run', () => {
  assert.ok(run([90, 90, 90, 90, 5, 90, 90, 90]).every((a) => a === 'none'));
});

test('a failed sample drops the baseline', () => {
  const decision = nextCpuSpin(
    { breaches: 2, last: { cpuSeconds: 10, at: T0 } },
    { now: T0 + 1, startedAt: START, cpuSeconds: null },
  );
  assert.equal(decision.state.last, null);
  assert.equal(decision.state.breaches, 2);
});

test('nothing is judged in the first ten minutes', () => {
  const decision = nextCpuSpin(
    { breaches: 3, last: { cpuSeconds: 0, at: 0 } },
    { now: T0 - 1, startedAt: START, cpuSeconds: 9999 },
  );
  assert.equal(decision.action, 'none');
  assert.equal(decision.state.last, null);
});

test('a shrinking total takes a new baseline instead of judging', () => {
  const decision = nextCpuSpin(
    { breaches: 3, last: { cpuSeconds: 500, at: T0 } },
    { now: T0 + cfg.intervalMs, startedAt: START, cpuSeconds: 3 },
  );
  assert.equal(decision.action, 'none');
  assert.equal(decision.state.last.cpuSeconds, 3);
});

/** A watchdog whose samples are resolved by hand. */
const harness = () => {
  const world = { skip: false, child: {}, pid: 42, startedAt: START };
  const requests = [];
  const restarts = [];
  const seen = [];
  let clock = T0;
  let cpuSeconds = 0;
  const tick = createWatchdogTick({
    sampler: { sample: (pid) => new Promise((resolve) => requests.push({ pid, resolve })) },
    observe: () => ({ ...world }),
    cfg,
    cpuEnabled: true,
    onStats: (stats) => seen.push(stats),
    onSpin: () => restarts.push(clock),
    log: () => {},
    now: () => clock,
  });
  const run = async (during) => {
    clock += cfg.intervalMs;
    cpuSeconds += cfg.intervalMs / 1000;
    const done = tick();
    during?.();
    requests.at(-1)?.resolve({ cpuSeconds, rssMb: 100, pids: [42] });
    await done;
  };
  return { world, requests, restarts, seen, tick, run };
};

test('recycles on the fourth breach and shares the sample with the RSS check', async () => {
  const h = harness();
  for (let i = 0; i < 4; i += 1) await h.run();
  assert.equal(h.restarts.length, 0);
  await h.run();
  assert.equal(h.restarts.length, 1);
  assert.equal(h.seen.length, 5);
  assert.equal(h.requests[0].pid, 42);
});

test('reset() forgets the breaches', async () => {
  const h = harness();
  for (let i = 0; i < 4; i += 1) await h.run();
  h.tick.reset();
  await h.run();
  assert.equal(h.restarts.length, 0);
});

test('takes no sample while skipping', async () => {
  const h = harness();
  h.world.skip = true;
  await h.tick();
  assert.equal(h.requests.length, 0);
});

test('discards a sample when the frontend changed while it was taken', async () => {
  const h = harness();
  for (let i = 0; i < 4; i += 1) await h.run();
  await h.run(() => (h.world.child = {}));
  await h.run(() => (h.world.skip = true));
  assert.equal(h.restarts.length, 0);
  assert.equal(h.seen.length, 4);
});

test('does not sample again while one is outstanding', async () => {
  const h = harness();
  const first = h.tick();
  await h.tick();
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve(null);
  await first;
});

// Task 1656 moved the watchdog from dev.js into dev-stack/frontend/watchdog.cjs.
test('the frontend watchdog runs on these settings and stops the sampler', () => {
  const watchdog = fs.readFileSync(
    path.join(__dirname, 'dev-stack', 'frontend', 'watchdog.cjs'),
    'utf8',
  );
  assert.match(watchdog, /cpuSpinConfig\(env\)/);
  assert.match(watchdog, /const env = deps\.env \|\| process\.env;/);
  assert.match(watchdog, /createWatchdogTick\(/);
  assert.match(watchdog, /FRONTEND_CPU_SPIN\.intervalMs\)/);
  assert.match(watchdog, /frontendWatchdogTick\.reset\(\)/);
  assert.match(watchdog, /frontendSampler\.stop\(\)/);
  assert.doesNotMatch(watchdog, /getFrontendTreeStats|consecutive minutes/);
  assert.doesNotMatch(devSource, /createWatchdogTick\(|getFrontendTreeStats/);
});
