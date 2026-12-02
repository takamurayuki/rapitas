'use strict';
/**
 * dev-stack-frontend.test
 *
 * Behaviour of dev-stack/frontend/ (task 1656): the frontend start and restart,
 * the RSS/CPU watchdog, the .next cleanup and the liveness check. Every
 * process, timer and git call is faked; nothing here starts a real frontend.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createFrontendControl } = require('./dev-stack/frontend/index.cjs');

// Never 3000/3001: a fake that leaked through must not reach a running server.
const PORT = 45998;
const flush = () => new Promise((resolve) => setImmediate(resolve));
const fakeChild = (pid) => Object.assign(new EventEmitter(), { pid, exitCode: null });

function setup(t, over = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-stack-frontend-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vars = { frontend: null, isCleaningUp: false, dependencySyncBlocked: false };
  const seen = { spawned: [], pidWrites: [], kills: [], warns: [], order: [], intervals: [] };
  seen.holds = [];
  const state = {
    get frontend() {
      return vars.frontend;
    },
    set frontend(value) {
      vars.frontend = value;
    },
    get isCleaningUp() {
      return vars.isCleaningUp;
    },
    get dependencySyncBlocked() {
      return vars.dependencySyncBlocked;
    },
    actualFrontendPort: PORT,
    actualBackendPort: PORT + 1,
  };
  const deps = {
    state,
    log: { info() {}, warn: (m) => seen.warns.push(m), error: (m) => seen.warns.push(m) },
    repoRoot: dir,
    frontendDir: dir,
    dataDir: path.join(dir, 'data'),
    frontendReadyTimeoutMs: 1000,
    ownerToken: () => 'token',
    killProcessTree: (child) => seen.kills.push(child),
    sleepSync: () => {},
    hasListenEntry: () => false,
    forceKillAllOnPort: () => {},
    writeFrontendPidFile: (pid) => seen.pidWrites.push(pid),
    isPortListening: async () => true,
    env: {},
    execSync: () => 'head-b\n',
    spawn: () => {
      const child = fakeChild(5000 + seen.spawned.length);
      seen.spawned.push(child);
      return child;
    },
    owner: { buildOwnedEnv: (env) => env, recordSpawnIdentitySync: () => null },
    waitForFrontendReady: async () => {},
    holdFrontendDown: (killedAt, aborted) =>
      new Promise((resolve) => seen.holds.push(() => resolve(!aborted()))),
    createProcessSampler: () => ({ stop: () => seen.order.push('sampler') }),
    createWatchdogTick: (opts) => {
      seen.watchdog = opts;
      const tick = () => {};
      tick.reset = () => seen.order.push('watchdog-reset');
      return tick;
    },
    createLivenessTick: (opts) => {
      seen.liveness = opts;
      return () => {};
    },
    timers: {
      setInterval: (fn, ms) => {
        const id = { fn, ms };
        seen.intervals.push(id);
        return id;
      },
      clearInterval: (id) => seen.order.push(id === seen.intervals[0] ? 'watchdog' : 'liveness'),
    },
    ...over,
  };
  const control = createFrontendControl(deps);
  return { vars, seen, control, dir, deps };
}

/** Runs a restart through its hold, which the fake resolves by hand. */
async function restart(h, reason, opts) {
  const done = h.control.restartFrontend(reason, opts);
  await flush();
  h.seen.holds.shift()?.();
  await done;
}

test('a spawn writes the live handle through the setter and records its PID', (t) => {
  const h = setup(t);
  h.control.startFrontendProcess();
  assert.equal(h.vars.frontend, h.seen.spawned[0]);
  assert.deepEqual(h.seen.pidWrites, [5000]);
});

test('a second restart while one is running spawns nothing more', async (t) => {
  const h = setup(t);
  h.control.startFrontendProcess();
  const first = h.control.restartFrontend('a');
  await h.control.restartFrontend('b');
  await flush();
  h.seen.holds.shift()();
  await first;
  assert.equal(h.seen.spawned.length, 2);
  assert.equal(h.seen.holds.length, 0);
});

test('a cleanup that begins during the hold leaves the frontend down', async (t) => {
  const h = setup(t);
  h.control.startFrontendProcess();
  const done = h.control.restartFrontend('a');
  await flush();
  h.vars.isCleaningUp = true;
  h.seen.holds.shift()();
  await done;
  assert.equal(h.seen.spawned.length, 1);
});

test('a dependency sync that fails during the hold leaves the frontend down', async (t) => {
  const h = setup(t);
  const done = h.control.restartFrontend('a');
  await flush();
  h.vars.dependencySyncBlocked = true;
  h.seen.holds.shift()();
  await done;
  assert.equal(h.seen.spawned.length, 0);
});

test('the late exit of a replaced child does not mark the new one dead (#1230)', async (t) => {
  const h = setup(t);
  h.control.startFrontendProcess();
  const old = h.seen.spawned[0];
  await restart(h, 'a');
  old.emit('exit', 1, null);
  h.control.startFrontendLiveness();
  assert.equal(h.seen.liveness.observe().exited, false);
  h.seen.spawned[1].emit('exit', 1, null);
  assert.equal(h.seen.liveness.observe().exited, true);
});

test('a restart resets the watchdog after the new spawn', async (t) => {
  const h = setup(t);
  await restart(h, 'a');
  assert.deepEqual(h.seen.order, ['watchdog-reset']);
  assert.equal(h.seen.spawned.length, 1);
});

/** Watchdog with the RSS check on and a 1 s uptime guard. */
const rssSetup = (t) =>
  setup(t, {
    env: { RAPITAS_FRONTEND_RSS_LIMIT_MB: '6144', RAPITAS_FRONTEND_MIN_UPTIME_MS: '1000' },
  });

test('RSS: ignored inside the uptime guard', (t) => {
  const h = rssSetup(t);
  h.control.startFrontendProcess();
  h.seen.watchdog.onStats({ rssMb: 9000 });
  h.seen.watchdog.onStats({ rssMb: 9000 });
  assert.equal(h.seen.kills.length, 0);
});

test('RSS: two breaches in a row restart, a dip below resets the count', async (t) => {
  const h = rssSetup(t);
  h.control.startFrontendProcess();
  t.mock.timers.tick(2000);
  h.seen.watchdog.onStats({ rssMb: 9000 });
  h.seen.watchdog.onStats({ rssMb: 100 });
  h.seen.watchdog.onStats({ rssMb: 9000 });
  assert.equal(h.seen.kills.length, 0);
  h.seen.watchdog.onStats({ rssMb: 9000 });
  assert.equal(h.seen.kills.length, 1);
  await flush();
  h.seen.holds.shift()();
  await flush();
  await flush();
  t.mock.timers.tick(2000);
  // The restart reset the count: one more breach is not enough.
  h.seen.watchdog.onStats({ rssMb: 9000 });
  assert.equal(h.seen.kills.length, 1);
});

test('RSS: a failed sample (0 MB or none) is skipped', (t) => {
  const h = rssSetup(t);
  h.control.startFrontendProcess();
  t.mock.timers.tick(2000);
  for (const stats of [null, { rssMb: 0 }, null, { rssMb: 0 }]) h.seen.watchdog.onStats(stats);
  assert.equal(h.seen.kills.length, 0);
});

test('the watchdog skips while cleaning up, restarting or without a child', async (t) => {
  const h = setup(t);
  assert.equal(h.seen.watchdog.observe().skip, true);
  h.control.startFrontendProcess();
  assert.equal(h.seen.watchdog.observe().skip, false);
  h.vars.isCleaningUp = true;
  assert.equal(h.seen.watchdog.observe().skip, true);
});

test('a CPU spin restarts with a forced cache clear', async (t) => {
  const h = setup(t);
  fs.mkdirSync(path.join(h.dir, '.next'));
  fs.mkdirSync(h.deps.dataDir);
  fs.writeFileSync(path.join(h.deps.dataDir, '.next-build-ref'), 'head-b');
  h.seen.watchdog.onSpin();
  await flush();
  assert.equal(fs.existsSync(path.join(h.dir, '.next')), false);
});

test('.next: kept while HEAD is unchanged, cleared when it moved', (t) => {
  const h = setup(t);
  const next = path.join(h.dir, '.next');
  fs.mkdirSync(next);
  fs.mkdirSync(h.deps.dataDir);
  const ref = path.join(h.deps.dataDir, '.next-build-ref');
  fs.writeFileSync(ref, 'head-b');
  h.control.maybeClearStaleNextCache();
  assert.equal(fs.existsSync(next), true);
  assert.equal(h.control.frontendNextCacheIsStale(), false);
  fs.writeFileSync(ref, 'head-a');
  assert.equal(h.control.frontendNextCacheIsStale(), true);
  h.control.maybeClearStaleNextCache();
  assert.equal(fs.existsSync(next), false);
  assert.equal(fs.readFileSync(ref, 'utf8'), 'head-b');
});

test('.next: no HEAD keeps it unless forced; no marker reads as not stale', (t) => {
  const noGit = () => {
    throw new Error('not a git repo');
  };
  const h = setup(t, { execSync: noGit });
  const next = path.join(h.dir, '.next');
  fs.mkdirSync(next);
  h.control.maybeClearStaleNextCache();
  assert.equal(fs.existsSync(next), true);
  assert.equal(h.control.frontendNextCacheIsStale(), false);
  h.control.maybeClearStaleNextCache(true);
  assert.equal(fs.existsSync(next), false);
});

test('.next: a failed removal still writes the marker', (t) => {
  const failing = {
    ...fs,
    rmSync: () => {
      throw new Error('EBUSY');
    },
  };
  const h = setup(t, { fs: failing });
  fs.mkdirSync(path.join(h.dir, '.next'));
  h.control.maybeClearStaleNextCache();
  assert.equal(fs.readFileSync(path.join(h.deps.dataDir, '.next-build-ref'), 'utf8'), 'head-b');
});

test('liveness: off with RAPITAS_FRONTEND_LIVENESS=0', (t) => {
  const h = setup(t, { env: { RAPITAS_FRONTEND_LIVENESS: '0' } });
  h.control.startFrontendLiveness();
  assert.equal(h.seen.liveness, undefined);
  assert.equal(h.seen.intervals.length, 0);
});

test('liveness: busy during a failed dependency sync, restarts on a restart decision', async (t) => {
  const h = setup(t);
  h.control.startFrontendLiveness();
  h.control.startFrontendLiveness();
  assert.equal(h.seen.intervals.length, 1);
  assert.equal(h.seen.liveness.observe().busy, false);
  h.vars.dependencySyncBlocked = true;
  assert.equal(h.seen.liveness.observe().busy, true);
  h.seen.liveness.act({ action: 'restart', reason: 'not-listening' });
  assert.equal(h.seen.kills.length, 1);
});

test('stopping the monitors clears the watchdog, then liveness, then the sampler', (t) => {
  const h = setup(t);
  h.control.startFrontendWatchdog();
  h.control.startFrontendLiveness();
  h.control.stopFrontendMonitors();
  assert.deepEqual(h.seen.order, ['watchdog', 'liveness', 'sampler']);
});
