'use strict';
/**
 * dev-stack-backend.test
 *
 * Behaviour of dev-stack/backend/ (task 1655). Every process, port, HTTP and
 * file dependency is faked: nothing here may reach the real backend.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBackendControl } = require('./dev-stack/backend/index.cjs');

// Never 3001: a fake that leaked through must not reach a running backend.
const PORT = 45999;
const flush = () => new Promise((resolve) => setImmediate(resolve));

const fakeChild = (pid) =>
  Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, killed: false });

/** Ends a fake child the way Node does: exit fields first, then the event. */
const exit = (child, code) => {
  child.exitCode = code;
  if (code === null) child.signalCode = 'SIGKILL';
  child.emit('exit', code);
};

/** An HTTP stand-in; `mode` decides how the shutdown request ends. */
function fakeHttp(requests, mode, onResponse) {
  return {
    request(options, cb) {
      requests.push(options);
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        if (mode.error) return void req.emit('error', mode.error);
        const res = Object.assign(new EventEmitter(), { statusCode: 200 });
        cb(res);
        res.emit('end');
        onResponse();
      };
      return req;
    },
  };
}

function setup(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});
  const seen = {
    spawned: [],
    balloons: [],
    pidWrites: [],
    pidRemoved: 0,
    kills: [],
    requests: [],
    pulls: [],
    frontendRestarts: [],
    events: [],
    warns: [],
    tauri: [],
  };
  const world = {
    holders: new Set(),
    ghost: false,
    sync: { ok: true },
    http: {},
    onShutdown: () => {},
    portRelease: async () => {},
    pull: async () => {},
  };
  const state = {
    backend: null,
    isBackendRestarting: false,
    isHotRestarting: false,
    lastRestartCompletedAt: 0,
    dependencySyncBlocked: false,
    isCleaningUp: false,
    frontend: { pid: 9 },
    actualBackendPort: PORT,
    actualFrontendPort: PORT - 1,
  };
  const control = createBackendControl({
    state,
    log: { info: () => {}, warn: (m) => seen.warns.push(m), error: () => {} },
    devSessionLog: { appendDevEvent: (name, fields) => seen.events.push({ name, ...fields }) },
    useWatch: false,
    repoRoot: 'R',
    backendDir: 'B',
    dataDir: 'D',
    dbPath: 'D/dev.db',
    ownBackendPolicy: 'policy-from-dev-js',
    ownerToken: () => 'token',
    killProcessTree: (...args) => seen.kills.push(args),
    sleepSync: () => {},
    pullLatestOnLaunch: async (trigger) => {
      seen.pulls.push(trigger);
      await world.pull();
    },
    restartFrontend: async (reason) => seen.frontendRestarts.push(reason),
    frontendNextCacheIsStale: () => false,
    kickTauriRebuild: (cause) => seen.tauri.push(cause),
    hasListenEntry: () => world.ghost,
    getListeningPids: () => world.holders,
    forceKillAllOnPort: () => false,
    waitForPortRelease: () => world.portRelease(),
    writeBackendPidFile: (pid) => seen.pidWrites.push(pid),
    removeBackendPidFile: () => (seen.pidRemoved += 1),
    killStrayBunProcesses: () => {},
    killStrayPlaywrightWorkers: () => {},
    killStrayBackendHelpers: () => {},
    syncDatabaseAndGenerateClient: () => {},
    owner: {
      buildOwnedEnv: (env, token) => ({ ...env, RAPITAS_DEV_OWNER: token }),
      recordSpawnIdentitySync: () => {},
    },
    spawn: (command, args, options) => {
      if (command === 'powershell') {
        seen.balloons.push(args.at(-1));
        return { unref: () => {} };
      }
      const child = fakeChild(100 + seen.spawned.length);
      seen.spawned.push({ child, options });
      return child;
    },
    http: fakeHttp(seen.requests, world.http, () => world.onShutdown()),
    fetch: async () => ({ ok: true }),
    syncForLaunch: () => world.sync,
    ...overrides,
  });
  const tick = async (ms) => {
    await flush();
    t.mock.timers.tick(ms);
    await flush();
  };
  return { control, state, seen, world, tick };
}

test('building the control reads no shared state', () => {
  const state = new Proxy(
    {},
    {
      get: (_, key) => {
        throw new ReferenceError(`${String(key)} read while building`);
      },
    },
  );
  const control = createBackendControl({ state });
  assert.deepEqual(Object.keys(control).sort(), [
    'hotRestartBackend',
    'restartBackend',
    'runDependencySync',
    'startBackend',
    'stopBackendCompletely',
  ]);
});

test('start spawns an owned backend on the current port and records its PID', (t) => {
  const { control, state, seen } = setup(t);
  control.startBackend();
  assert.equal(seen.spawned.length, 1);
  assert.equal(state.backend, seen.spawned[0].child);
  assert.equal(seen.spawned[0].options.env.PORT, String(PORT));
  assert.equal(seen.spawned[0].options.env.DATABASE_URL, 'file:D/dev.db');
  assert.equal(seen.spawned[0].options.env.RAPITAS_DEV_OWNER, 'token');
  assert.deepEqual(seen.pidWrites, [100]);
});

test('start refuses while the previous backend is alive', (t) => {
  const { control, seen } = setup(t);
  control.startBackend();
  control.startBackend();
  assert.equal(seen.spawned.length, 1);
});

test('a held port refuses the start and retries until it is free', async (t) => {
  const { control, seen, world, tick } = setup(t);
  // NOTE: start.cjs ignores its own PID as a holder; a fixed value can collide with the runner PID.
  world.holders = new Set([process.pid + 1]);
  control.startBackend();
  control.startBackend();
  assert.equal(seen.spawned.length, 0);
  world.holders = new Set();
  await tick(14_999);
  assert.equal(seen.spawned.length, 0);
  await tick(1);
  assert.equal(seen.spawned.length, 1);
});

test('a ghost socket that survives the sweep refuses the start', (t) => {
  const { control, seen, world } = setup(t);
  world.ghost = true;
  control.startBackend();
  assert.equal(seen.spawned.length, 0);
});

test('exit 75 restarts; exit 0 stays stopped', async (t) => {
  const { control, seen, tick } = setup(t);
  control.startBackend();
  exit(seen.spawned[0].child, 75);
  await tick(0);
  assert.deepEqual(seen.pulls, ['restart']);
  assert.equal(seen.spawned.length, 2);
  exit(seen.spawned[1].child, 0);
  await tick(60_000);
  assert.equal(seen.spawned.length, 2);
  assert.ok(seen.warns.some((m) => m.includes('code 0')));
});

// The backend's restart-only request leaves this marker before exiting 75.
test('exit 75 after a restart-only request skips the pull once', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-stack-skip-pull-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { control, seen, tick } = setup(t, { dataDir });
  // setup() fixes Date.now() at 1_000_000; the marker is five seconds old.
  fs.writeFileSync(path.join(dataDir, '.restart-skip-pull-once'), String(995_000));
  control.startBackend();
  exit(seen.spawned[0].child, 75);
  await tick(0);
  assert.deepEqual(seen.pulls, []);
  assert.equal(seen.spawned.length, 2);
  assert.ok(seen.events.some((e) => e.name === 'dev_pull' && e.action === 'skipped-restart-only'));
  assert.equal(fs.existsSync(path.join(dataDir, '.restart-skip-pull-once')), false);
  // One-shot: the next exit-75 restart (e.g. /deploy/now) pulls as before.
  exit(seen.spawned[1].child, 75);
  await tick(0);
  assert.deepEqual(seen.pulls, ['restart']);
});

// A marker that is there but cannot be read (here a directory: EISDIR) still
// stands for "do not update", so the pull is skipped, with a warning and a log
// line that tells it apart from a marker that was read.
test('exit 75 with an unreadable restart-only marker skips the pull and warns', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-stack-skip-pull-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { control, seen, tick } = setup(t, { dataDir });
  fs.mkdirSync(path.join(dataDir, '.restart-skip-pull-once'));
  control.startBackend();
  exit(seen.spawned[0].child, 75);
  await tick(0);
  assert.deepEqual(seen.pulls, []);
  assert.equal(seen.spawned.length, 2);
  const pullEvents = seen.events.filter((e) => e.name === 'dev_pull');
  assert.deepEqual(pullEvents, [
    { name: 'dev_pull', action: 'skipped-marker-unreadable', trigger: 'restart', code: 'EISDIR' },
  ]);
  const warned = console.warn.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(warned.some((m) => m.includes('EISDIR')));
});

// A marker the restart could not delete is still there at the next exit 75
// (here 30s later, inside the 2-minute limit); that restart must pull.
test('an undeletable restart-only marker skips only the first exit-75 pull', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-stack-skip-pull-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { control, seen, tick } = setup(t, { dataDir });
  const marker = path.join(dataDir, '.restart-skip-pull-once');
  fs.writeFileSync(marker, String(995_000));
  const realRm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (target, ...rest) => {
    if (target === marker) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
    return realRm(target, ...rest);
  });
  control.startBackend();
  exit(seen.spawned[0].child, 75);
  await tick(0);
  assert.deepEqual(seen.pulls, []);
  assert.ok(fs.existsSync(marker));
  const warned = console.warn.mock.calls.map((c) => String(c.arguments[0]));
  assert.ok(warned.some((m) => m.includes('Could not delete') && m.includes('EBUSY')));
  await tick(30_000);
  exit(seen.spawned[1].child, 75);
  await tick(0);
  assert.deepEqual(seen.pulls, ['restart']);
});

test('non-zero and signal exits recover; the fourth crash in 30s stops', async (t) => {
  const { control, state, seen, tick } = setup(t);
  control.startBackend();
  for (const [index, code] of [1, null, 139].entries()) {
    exit(seen.spawned[index].child, code);
    assert.equal(state.backend, null);
    await tick(2_000);
    assert.equal(seen.spawned.length, index + 2);
  }
  exit(seen.spawned[3].child, 1);
  await tick(2_000);
  assert.equal(seen.spawned.length, 4);
  assert.equal(seen.balloons.length, 1);
  assert.match(seen.balloons[0], /4回連続/);
});

test('an exit during cleanup is ignored', async (t) => {
  const { control, state, seen, tick } = setup(t);
  control.startBackend();
  state.isCleaningUp = true;
  exit(seen.spawned[0].child, 1);
  await tick(5_000);
  assert.equal(seen.spawned.length, 1);
});

test('stop asks for a graceful shutdown and clears the handle', async (t) => {
  const { control, state, seen, world } = setup(t);
  control.startBackend();
  state.isCleaningUp = true;
  world.onShutdown = () => setImmediate(() => exit(seen.spawned[0].child, 0));
  await control.stopBackendCompletely();
  assert.equal(seen.requests[0].port, PORT);
  assert.equal(seen.requests[0].path, '/agents/shutdown');
  assert.deepEqual(seen.kills, []);
  assert.equal(state.backend, null);
  assert.equal(seen.pidRemoved, 1);
});

test('an unreachable shutdown API force-stops with the policy dev.js passed', async (t) => {
  const { control, seen, world } = setup(t);
  control.startBackend();
  world.http.error = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  await control.stopBackendCompletely();
  assert.deepEqual(seen.kills, [
    [seen.spawned[0].child, 'dev-restart-backend', 'policy-from-dev-js'],
  ]);
});

test('stop cancels an armed start retry', async (t) => {
  const { control, seen, world, tick } = setup(t);
  // NOTE: start.cjs ignores its own PID as a holder; a fixed value can collide with the runner PID.
  world.holders = new Set([process.pid + 1]);
  control.startBackend();
  await control.stopBackendCompletely();
  world.holders = new Set();
  await tick(120_000);
  assert.equal(seen.spawned.length, 0);
});

test('stop keeps a backend that appeared while it awaited the port', async (t) => {
  const { control, state, seen, world } = setup(t);
  control.startBackend();
  const replacement = fakeChild(555);
  world.portRelease = async () => {
    state.backend = replacement;
  };
  await control.stopBackendCompletely(true);
  assert.equal(state.backend, replacement);
  assert.equal(seen.pidRemoved, 0);
});

test('a failed dependency sync blocks and reports', (t) => {
  const { control, state, seen, world } = setup(t);
  world.sync = { ok: false, reason: 'install-failed', frontendStopped: true };
  assert.equal(control.runDependencySync('startup'), false);
  assert.equal(state.dependencySyncBlocked, true);
  assert.equal(seen.balloons.length, 1);
  assert.equal(seen.events[0].phase, 'startup');
});

test('the dependency sync stops the live frontend handle', (t) => {
  const { control, state, seen } = setup(t, {
    syncForLaunch: ({ stopFrontend }) => {
      stopFrontend();
      return { ok: true };
    },
  });
  state.frontend = { pid: 77 };
  assert.equal(control.runDependencySync('startup'), true);
  assert.deepEqual(seen.kills, [[{ pid: 77 }]]);
});

test('only a restart brings the stopped frontend back, once', async (t) => {
  const { control, seen, world } = setup(t);
  world.sync = { ok: true, frontendStopped: true };
  control.runDependencySync('startup');
  world.sync = { ok: true };
  await control.restartBackend(true);
  assert.deepEqual(seen.frontendRestarts, []);
  world.sync = { ok: true, frontendStopped: true };
  seen.spawned.at(-1).child.exitCode = 0;
  await control.restartBackend(true);
  assert.deepEqual(seen.frontendRestarts, ['dependencies-reinstalled']);
  world.sync = { ok: true };
  seen.spawned.at(-1).child.exitCode = 0;
  await control.restartBackend(true);
  assert.equal(seen.frontendRestarts.length, 1);
  assert.equal(seen.tauri.length, 3);
});

test('a second restart is ignored while one runs', async (t) => {
  const { control, state, seen, world } = setup(t);
  let release;
  world.pull = () => new Promise((resolve) => (release = resolve));
  const first = control.restartBackend(true);
  await flush();
  assert.equal(state.isBackendRestarting, true);
  await control.restartBackend(true);
  await control.hotRestartBackend();
  release();
  await first;
  assert.equal(seen.pulls.length, 1);
  assert.equal(seen.spawned.length, 1);
  assert.equal(state.isBackendRestarting, false);
});

test('a restart that throws releases the guard', async (t) => {
  const { control, state, seen, world } = setup(t);
  world.pull = async () => {
    throw new Error('boom');
  };
  await assert.rejects(control.restartBackend(true), /boom/);
  assert.equal(state.isBackendRestarting, false);
  assert.equal(seen.spawned.length, 0);
});

test('a failed dependency sync does not start the backend on restart', async (t) => {
  const { control, seen, world } = setup(t);
  world.sync = { ok: false, reason: 'install-failed' };
  await control.restartBackend(true);
  assert.equal(seen.spawned.length, 0);
});

test('hot restart holds both guards, then releases them and stamps the time', async (t) => {
  const { control, state, seen, world } = setup(t);
  const during = [];
  world.portRelease = async () => {
    during.push([state.isHotRestarting, state.isBackendRestarting]);
  };
  await control.hotRestartBackend();
  assert.deepEqual(during, [[true, true]]);
  assert.deepEqual([state.isHotRestarting, state.isBackendRestarting], [false, false]);
  assert.equal(state.lastRestartCompletedAt, 1_000_000);
  assert.equal(seen.spawned.length, 1);
});

test('a holder that is this process does not refuse the start', (t) => {
  const { control, seen, world } = setup(t);
  // start.cjs drops its own PID from the holders, so a held port owned by us must not block the start.
  world.holders = new Set([process.pid]);
  control.startBackend();
  assert.equal(seen.spawned.length, 1);
});
