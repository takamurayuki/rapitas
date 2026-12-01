'use strict';
/**
 * dev-stack-lifecycle.test
 *
 * Behaviour of dev-stack/lifecycle/ (task 1656): the backend file watcher and
 * the exit cleanup. Watchers, kills, ports and the owner are faked: nothing here
 * may stop a real process or reach the running backend.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFileWatcher, createShutdown } = require('./dev-stack/lifecycle/index.cjs');

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A file watcher over a fake fs; `emit(name)` fires a change in services/. */
function watcherSetup(t, over = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, () => {});
  const seen = { hot: 0, full: 0, closed: 0, callbacks: [] };
  const vars = { isHotRestarting: false, lastRestartCompletedAt: 0, agentActive: false };
  const fakeFs = {
    existsSync: (p) => /services|prisma/.test(p),
    statSync: () => ({ isDirectory: () => true }),
    watch: (p, opts, cb) => {
      seen.callbacks.push(cb);
      return Object.assign(new EventEmitter(), { close: () => (seen.closed += 1) });
    },
  };
  const control = createFileWatcher({
    state: vars,
    backendDir: '/backend',
    fs: fakeFs,
    isAgentExecutionActive: async () => vars.agentActive,
    restartBackend: async () => (seen.full += 1),
    hotRestartBackend: async () => (seen.hot += 1),
    ...over,
  });
  control.startFileWatcher();
  const emit = (name, which = 0) => seen.callbacks[which]('change', name);
  return { seen, vars, control, emit };
}

test('changes within 500 ms are applied as one hot restart', async (t) => {
  const h = watcherSetup(t);
  h.emit('a.ts');
  t.mock.timers.tick(300);
  h.emit('b.ts');
  h.emit('notes.md');
  t.mock.timers.tick(500);
  await flush();
  assert.equal(h.seen.hot, 1);
  assert.equal(h.seen.full, 0);
});

test('a Prisma schema change restarts the backend fully', async (t) => {
  const h = watcherSetup(t);
  h.emit('schema\\task.prisma', 1);
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual([h.seen.full, h.seen.hot], [1, 0]);
});

test('the regenerated schema.desktop/ never triggers a restart', async (t) => {
  const h = watcherSetup(t);
  h.emit('schema.desktop\\task.prisma', 1);
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual([h.seen.full, h.seen.hot], [0, 0]);
});

test('changes during a hot restart or its 3 s cooldown are ignored', async (t) => {
  const h = watcherSetup(t);
  h.vars.isHotRestarting = true;
  h.emit('a.ts');
  h.vars.isHotRestarting = false;
  h.vars.lastRestartCompletedAt = Date.now() - 2999;
  h.emit('b.ts');
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(h.seen.hot, 0);
  h.emit('c.ts');
  t.mock.timers.tick(500);
  await flush();
  assert.equal(h.seen.hot, 1);
});

test('an active agent defers the restart until it finishes', async (t) => {
  const h = watcherSetup(t);
  h.vars.agentActive = true;
  h.emit('a.ts');
  t.mock.timers.tick(500);
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(h.seen.hot, 0);
  h.vars.agentActive = false;
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(h.seen.hot, 1);
  t.mock.timers.tick(20_000);
  await flush();
  assert.equal(h.seen.hot, 1);
});

test('closing the watchers closes each once and forgets them', (t) => {
  const h = watcherSetup(t);
  h.control.closeFileWatchers();
  h.control.closeFileWatchers();
  assert.equal(h.seen.closed, 2);
});

const POLICY = Symbol('own-backend-policy');
const child = (name) => ({
  name,
  exitCode: null,
  signalCode: null,
  kill: (signal) => child.signals.push([name, signal]),
});
child.signals = [];

/** The exit cleanup over fakes; `listening` decides what hasListenEntry sees. */
function shutdownSetup(over = {}) {
  child.signals = [];
  const order = [];
  const kills = [];
  const direct = [];
  const vars = { isCleaningUp: false, preserveRunningServers: false };
  const state = {
    get isCleaningUp() {
      return vars.isCleaningUp;
    },
    set isCleaningUp(value) {
      vars.isCleaningUp = value;
    },
    get preserveRunningServers() {
      return vars.preserveRunningServers;
    },
    backend: child('backend'),
    frontend: child('frontend'),
    actualBackendPort: 45999,
    actualFrontendPort: 45998,
  };
  const step = (name) => () => order.push(name);
  const deps = {
    state,
    own: (source, reason) => ({ source, reason }),
    ownBackendPolicy: POLICY,
    backendPort: 45999,
    frontendPort: 45998,
    llamaServerPort: 45997,
    sleepSync: () => {},
    killProcessTree: (c, source, policy) => kills.push([c && c.name, source, policy]),
    stopFrontendMonitors: step('stopFrontendMonitors'),
    closeFileWatchers: step('closeFileWatchers'),
    cleanupAgentPidFiles: step('cleanupAgentPidFiles'),
    killStrayBunProcesses: () => {},
    killStrayPlaywrightWorkers: () => {},
    killStrayBackendHelpers: () => {},
    hasListenEntry: () => false,
    tryGracefulShutdownSync: () => false,
    killZombieSocketOwners: () => {},
    forceKillAllOnPort: () => {},
    getListeningPids: () => new Set([4242]),
    removeBackendPidFile: step('removeBackendPidFile'),
    removeFrontendPidFile: step('removeFrontendPidFile'),
    owner: {
      CLEANUP_KILL_BUDGET_MS: 4000,
      withKillBudget: (ms, steps) => {
        steps();
        return { exceeded: Boolean(over.exceeded) };
      },
      forceKillPid: (pid, opts) => direct.push([pid, opts]),
    },
    ...over,
  };
  const { cleanupSync } = createShutdown(deps);
  return { cleanupSync, vars, order, kills, direct };
}

test('the second cleanup does nothing', (t) => {
  t.mock.method(console, 'log', () => {});
  const h = shutdownSetup();
  h.cleanupSync();
  const after = h.order.length;
  h.cleanupSync();
  assert.equal(h.order.length, after);
  assert.equal(h.vars.isCleaningUp, true);
});

test('preserved servers are left alone, monitors included', (t) => {
  t.mock.method(console, 'log', () => {});
  const h = shutdownSetup();
  h.vars.preserveRunningServers = true;
  h.cleanupSync();
  assert.deepEqual(h.order, []);
  assert.deepEqual(h.kills, []);
  assert.equal(h.vars.isCleaningUp, true);
});

test('monitors stop, then watchers close, then the kill steps run', (t) => {
  t.mock.method(console, 'log', () => {});
  const h = shutdownSetup();
  h.cleanupSync();
  assert.deepEqual(h.order.slice(0, 3), [
    'stopFrontendMonitors',
    'closeFileWatchers',
    'cleanupAgentPidFiles',
  ]);
});

test('the backend stop carries the policy dev.js handed over, unchanged', (t) => {
  t.mock.method(console, 'log', () => {});
  const h = shutdownSetup();
  h.cleanupSync();
  assert.deepEqual(h.kills, [
    ['backend', 'dev-cleanup', POLICY],
    ['frontend', undefined, undefined],
  ]);
});

test('a graceful backend shutdown ends with the frontend stop only', (t) => {
  t.mock.method(console, 'log', () => {});
  let listening = true;
  const h = shutdownSetup({
    hasListenEntry: () => listening,
    tryGracefulShutdownSync: () => {
      listening = false;
      return true;
    },
  });
  h.cleanupSync();
  assert.deepEqual(h.kills, [['frontend', undefined, undefined]]);
  assert.deepEqual(h.direct, []);
});

test('a port that stays held gets a direct kill through own()', (t) => {
  t.mock.method(console, 'log', () => {});
  const h = shutdownSetup({ hasListenEntry: (port) => port === 45997 });
  h.cleanupSync();
  assert.deepEqual(h.direct, [[4242, { source: 'dev-cleanup', reason: 'cleanup-direct 45997' }]]);
});

test('past the kill budget only our own child handles are killed', (t) => {
  for (const level of ['log', 'warn']) t.mock.method(console, level, () => {});
  const h = shutdownSetup({ exceeded: true });
  h.cleanupSync();
  assert.deepEqual(child.signals, [
    ['backend', 'SIGKILL'],
    ['frontend', 'SIGKILL'],
  ]);
});
