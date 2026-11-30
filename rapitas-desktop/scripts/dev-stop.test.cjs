/**
 * dev-stop tests
 *
 * Drives stopDevStack against a fake process table: who is asked, killed and
 * checked, in which order. Nothing here stops a real process or port.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const devStop = require('./dev-stop.cjs');

const BACKEND = 3001;
const FRONTEND = 3000;

/**
 * A fake dev stack: the original dev.js, the backend shell (bun + agent-worker)
 * and the frontend shell (Next.js + postcss worker), plus the calls made.
 */
function world(over = {}) {
  const calls = [];
  const procs = new Map();
  const add = (pid, name, parent = 0) => procs.set(pid, { name, parent, alive: true });
  add(100, 'dev.js');
  add(200, 'backend-shell', 100);
  add(201, 'bun backend', 200);
  add(202, 'agent-worker', 201);
  add(300, 'frontend-shell', 100);
  add(301, 'next dev', 300);
  add(302, 'postcss worker', 301);
  const listening = new Map([
    [BACKEND, 201],
    [FRONTEND, 301],
  ]);
  const files = {
    'dev.pid': { pid: 100, birth: '1', exe: 'node.exe' },
    'backend.pid': { pid: 200, birth: '2', exe: 'cmd.exe' },
    'frontend.pid': { pid: 300, birth: '3', exe: 'cmd.exe' },
    ...over.files,
  };
  const kill = (pid, tree) => {
    const p = procs.get(pid);
    if (!p || !p.alive) return 'gone';
    p.alive = false;
    if (tree) for (const [c, q] of procs) if (q.parent === pid && q.alive) kill(c, true);
    return 'killed';
  };
  let clock = 0;
  const deps = {
    selfPid: 999,
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
    log: () => {},
    readPidFile: (name) => (name in files ? files[name] : null),
    removePidFile: (name) => {
      calls.push(`rm ${name}`);
      delete files[name];
    },
    killPidFile: (info, { name, tree }) => {
      calls.push(`kill-file ${name} tree=${tree}`);
      if (over.refuse && over.refuse.includes(name)) return 'refused';
      return kill(info.pid, tree);
    },
    httpPostStatus: (port, route) => {
      calls.push(`post ${port}${route}`);
      const status = over.status === undefined ? 200 : over.status;
      if (status === 200 && over.backendExitsOnRequest !== false) {
        procs.get(201).alive = false;
        procs.get(202).alive = false;
      }
      return status;
    },
    isListening: (port) => {
      const pid = listening.get(port);
      return pid !== undefined && procs.has(pid) && procs.get(pid).alive;
    },
    listeningPids: (port) => {
      const pid = listening.get(port);
      return pid !== undefined && procs.get(pid) && procs.get(pid).alive ? [pid] : [];
    },
    isRapitasOwned: (pid) => !(over.foreign || []).includes(pid),
    killPid: (pid) => {
      calls.push(`kill-pid ${pid}`);
      kill(pid, true);
    },
    sweepStrays: () => calls.push('sweep'),
    ...over.deps,
  };
  const alive = (pid) => procs.get(pid).alive;
  return {
    calls,
    deps,
    alive,
    procs,
    listening,
    files,
    tick: (ms) => {
      clock += ms;
    },
  };
}

const OPTS = { ports: [BACKEND, FRONTEND], requiredPorts: [BACKEND, FRONTEND], budgetMs: 30_000 };

test('a graceful backend stop still stops the frontend, postcss and agent-worker', () => {
  const w = world();
  const r = devStop.stopDevStack(OPTS, w.deps);
  for (const pid of [100, 201, 202, 300, 301, 302]) assert.equal(w.alive(pid), false, `pid ${pid}`);
  assert.ok(w.calls.includes('kill-file frontend.pid tree=true'));
  assert.ok(w.calls.includes('kill-file backend.pid tree=true'));
  assert.equal(r.ok, true);
  assert.deepEqual(r.busyPorts, []);
});

test('stops the original dev.js first, by its file and without its tree', () => {
  const w = world();
  devStop.stopDevStack(OPTS, w.deps);
  assert.equal(w.calls[0], 'kill-file dev.pid tree=false');
  assert.ok(
    w.calls.indexOf('kill-file dev.pid tree=false') <
      w.calls.indexOf(`post ${BACKEND}/agents/shutdown`),
  );
  assert.ok(w.calls.includes('rm dev.pid'));
});

test('asks the backend before sweeping strays, then kills, then frees the ports', () => {
  const w = world();
  devStop.stopDevStack(OPTS, w.deps);
  const at = (c) => w.calls.indexOf(c);
  assert.ok(at(`post ${BACKEND}/agents/shutdown`) < at('kill-file frontend.pid tree=true'));
  assert.ok(at('kill-file frontend.pid tree=true') < at('kill-file backend.pid tree=true'));
  assert.ok(at('kill-file backend.pid tree=true') < at('sweep'));
});

test('a refused dev.js file (reused PID) is not killed and the stop goes on', () => {
  const w = world({ refuse: ['dev.pid'] });
  const r = devStop.stopDevStack(OPTS, w.deps);
  assert.equal(w.alive(100), true);
  assert.equal(r.steps[0].result, 'refused');
  assert.equal(w.alive(301), false);
  assert.equal(r.ok, true);
});

test('skips a dev.pid that points at itself or has no identity', () => {
  const self = world({ files: { 'dev.pid': { pid: 999, birth: '1', exe: 'node.exe' } } });
  assert.equal(devStop.stopDevStack(OPTS, self.deps).steps[0].result, 'self');
  assert.ok(!self.calls.includes('kill-file dev.pid tree=false'));
  assert.ok(!self.calls.includes('rm dev.pid'));
  const none = world({ files: { 'dev.pid': null } });
  assert.equal(devStop.stopDevStack(OPTS, none.deps).steps[0].result, 'absent');
});

test('a rejected (401) or unreachable request does not wait for the port', () => {
  for (const [status, want] of [
    [401, 'rejected'],
    [null, 'unreachable'],
  ]) {
    const w = world({ status });
    const r = devStop.stopDevStack(OPTS, w.deps);
    const asked = r.steps.find((s) => s.step === 'request-shutdown');
    assert.equal(asked.result, want);
    assert.equal(r.steps.find((s) => s.step === 'wait-port').result, 'skipped');
    assert.equal(w.alive(201), false);
    assert.equal(r.ok, true);
  }
});

test('requestShutdown maps 2xx, other statuses and a failed connection', () => {
  const at = (status) => ({ httpPostStatus: () => status });
  assert.equal(devStop.requestShutdown(BACKEND, at(200)), 'accepted');
  assert.equal(devStop.requestShutdown(BACKEND, at(204)), 'accepted');
  assert.equal(devStop.requestShutdown(BACKEND, at(401)), 'rejected');
  assert.equal(devStop.requestShutdown(BACKEND, at(500)), 'rejected');
  assert.equal(devStop.requestShutdown(BACKEND, at(null)), 'unreachable');
  const throws = {
    httpPostStatus: () => {
      throw new Error('spawn failed');
    },
  };
  assert.equal(devStop.requestShutdown(BACKEND, throws), 'unreachable');
});

test('never kills a port owner that is not rapitas, and reports the port busy', () => {
  const w = world({ files: { 'frontend.pid': null } });
  w.procs.set(500, { name: 'someone else', parent: 0, alive: true });
  w.listening.set(FRONTEND, 500);
  const r = devStop.stopDevStack(OPTS, { ...w.deps, isRapitasOwned: (pid) => pid !== 500 });
  assert.equal(w.alive(500), true);
  assert.ok(!w.calls.includes('kill-pid 500'));
  assert.deepEqual(r.busyPorts, [FRONTEND]);
  assert.equal(r.ok, false);
});

test('a port still held after the PID files is freed by its rapitas owner', () => {
  const w = world({ files: { 'frontend.pid': null } });
  const r = devStop.stopDevStack(OPTS, w.deps);
  assert.ok(w.calls.includes('kill-pid 301'));
  assert.equal(w.alive(302), false);
  assert.equal(r.ok, true);
});

test('past the budget it stops killing and reports failure', () => {
  const w = world({ status: 200, backendExitsOnRequest: false, files: { 'frontend.pid': null } });
  const slowSleep = (ms) => w.tick(ms * 10);
  const r = devStop.stopDevStack({ ...OPTS, budgetMs: 1_000 }, { ...w.deps, sleep: slowSleep });
  assert.equal(r.budgetExceeded, true);
  assert.ok(!w.calls.includes('kill-pid 301'));
  assert.equal(r.ok, false);
  assert.ok(r.busyPorts.includes(FRONTEND));
});

test('only the required ports decide ok', () => {
  const w = world();
  w.procs.set(600, { name: 'llama', parent: 0, alive: true });
  w.listening.set(8922, 600);
  const r = devStop.stopDevStack(
    { ...OPTS, ports: [BACKEND, FRONTEND, 8922] },
    { ...w.deps, isRapitasOwned: (pid) => pid !== 600 },
  );
  assert.deepEqual(r.busyPorts, [8922]);
  assert.equal(r.ok, true);
});

test('releasePorts calls the ghost recovery when a LISTEN entry has no live owner', () => {
  const seen = [];
  let ghost = true;
  const r = devStop.releasePorts([BACKEND], {
    isListening: () => ghost,
    listeningPids: () => [],
    isRapitasOwned: () => true,
    killPid: () => assert.fail('no pid to kill'),
    recoverGhost: (port) => {
      seen.push(port);
      ghost = false;
    },
    sleep: () => {},
    now: () => 0,
  });
  assert.deepEqual(seen, [BACKEND]);
  assert.deepEqual(r, { free: [BACKEND], busy: [] });
});

test('releasePorts with no ports does nothing', () => {
  assert.deepEqual(
    devStop.releasePorts([], { isListening: () => assert.fail('not asked'), now: () => 0 }),
    { free: [], busy: [] },
  );
});

test('the owner file holds this dev.js identity and is removed only by its writer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-stop-'));
  try {
    const read = () => ({ birth: '638700000000000000', exe: 'node.exe' });
    assert.equal(devStop.writeOwnerFile(dir, read, 4242), true);
    const info = JSON.parse(fs.readFileSync(path.join(dir, devStop.OWNER_FILE), 'utf8'));
    assert.equal(info.pid, 4242);
    assert.equal(info.birth, '638700000000000000');
    assert.equal(info.exe, 'node.exe');
    assert.equal(devStop.removeOwnerFileIfMine(dir, 5000), false);
    assert.ok(fs.existsSync(path.join(dir, devStop.OWNER_FILE)));
    assert.equal(devStop.removeOwnerFileIfMine(dir, 4242), true);
    assert.ok(!fs.existsSync(path.join(dir, devStop.OWNER_FILE)));
    assert.equal(devStop.removeOwnerFileIfMine(dir, 4242), false);
    assert.equal(
      devStop.writeOwnerFile(dir, () => null, 4242),
      false,
    );
    assert.equal(
      devStop.writeOwnerFile(dir, () => ({ birth: '', exe: 'node.exe' }), 4242),
      false,
    );
    assert.ok(!fs.existsSync(path.join(dir, devStop.OWNER_FILE)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dev.js --stop runs stopDevStack and the exit cleanup frees ports through releasePorts', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dev.js'), 'utf8');
  const stop = src.slice(src.indexOf('if (stopOnly) {'));
  assert.ok(stop.indexOf('isCleaningUp = true') < stop.indexOf('devStop.stopDevStack('));
  assert.match(stop, /process\.exit\(result\.ok \? 0 : 1\)/);
  assert.match(src, /devStop\.releasePorts\(/);
  assert.match(src, /devStop\.writeOwnerFile\(/);
  assert.match(src, /devStop\.removeOwnerFileIfMine\(/);
  assert.doesNotMatch(src, /function tryGracefulShutdownSync/);
});
