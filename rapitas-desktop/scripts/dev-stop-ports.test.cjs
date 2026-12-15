/**
 * dev-stop port tests
 *
 * Runs stopDevStack against real listening child processes on ports the OS
 * assigns (listen(0)), so "the ports are free afterwards" is a real socket
 * check. Never touches ports 3000 / 3001.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const devStop = require('./dev-stop.cjs');

const children = [];
const fixturePorts = new Set();
const blockedPorts = [];

function assertFixturePort(port) {
  if (fixturePorts.has(port) && port !== 3000 && port !== 3001) return;
  blockedPorts.push(port);
  assert.fail('テスト用の待ち受け以外への接続を遮断: ' + port);
}

function httpPostStatus(port, route, timeoutMs) {
  assertFixturePort(port);
  return devStop.httpPostStatusSync(port, route, timeoutMs);
}

/**
 * Start a child that listens on an OS-assigned port and prints the port. It
 * exits by itself after lifetimeMs, so an abandoned one cannot outlive the run.
 */
function listener(lifetimeMs = 60_000) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const s=require('net').createServer((c)=>{c.on('error',()=>{});c.end()}).listen(0,'127.0.0.1',()=>console.log(s.address().port));setTimeout(()=>process.exit(1),${lifetimeMs})`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  children.push(child);
  return new Promise((resolve, reject) => {
    child.stdout.once('data', (d) => {
      const port = Number(String(d).trim());
      fixturePorts.add(port);
      resolve({ child, port });
    });
    child.once('error', reject);
  });
}

/** Synchronous "is anything accepting on this port" check, in a child node. */
function isListeningSync(port) {
  assertFixturePort(port);
  const script = `require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))`;
  return spawnSync(process.execPath, ['-e', script], { timeout: 5_000 }).status === 0;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function realDeps(owners, rapitas) {
  return {
    selfPid: process.pid,
    now: Date.now,
    sleep: sleepSync,
    log: () => {},
    readPidFile: () => null,
    removePidFile: () => assert.fail('no PID file to remove'),
    killPidFile: () => assert.fail('no PID file to kill'),
    httpPostStatus,
    isListening: isListeningSync,
    listeningPids: (port) => (owners.has(port) ? [owners.get(port).pid] : []),
    isRapitasOwned: (pid) => rapitas.has(pid),
    killPid: (pid) => {
      for (const c of owners.values()) if (c.pid === pid) c.kill();
    },
    sweepStrays: () => {},
  };
}

test.after(() => {
  for (const c of children) if (c.exitCode === null) c.kill();
});
test.afterEach(() => assert.deepEqual(blockedPorts.splice(0), []));

test('frees both OS-assigned ports owned by rapitas processes', async () => {
  const a = await listener();
  const b = await listener();
  const ports = [a.port, b.port];
  assert.ok(!ports.includes(3000) && !ports.includes(3001), `ports ${ports}`);
  assert.ok(ports.every(isListeningSync));
  const owners = new Map([
    [a.port, a.child],
    [b.port, b.child],
  ]);
  const r = devStop.stopDevStack(
    { ports, budgetMs: 15_000 },
    realDeps(owners, new Set([a.child.pid, b.child.pid])),
  );
  // Nothing answers HTTP on a raw TCP listener, so the request is not accepted.
  assert.notEqual(r.steps.find((s) => s.step === 'request-shutdown').result, 'accepted');
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  assert.deepEqual(r.busyPorts, []);
  assert.ok(!ports.some(isListeningSync));
});

test('a port held by a process that is not rapitas stays busy and fails the stop', async () => {
  const mine = await listener();
  const theirs = await listener();
  const ports = [mine.port, theirs.port];
  assert.ok(!ports.includes(3000) && !ports.includes(3001), `ports ${ports}`);
  assert.ok(ports.every(isListeningSync));
  const owners = new Map([
    [mine.port, mine.child],
    [theirs.port, theirs.child],
  ]);
  const r = devStop.stopDevStack(
    { ports, budgetMs: 15_000 },
    realDeps(owners, new Set([mine.child.pid])),
  );
  assert.equal(r.ok, false, JSON.stringify(r.steps));
  assert.deepEqual(r.busyPorts, [theirs.port]);
  assert.equal(isListeningSync(mine.port), false);
  assert.equal(isListeningSync(theirs.port), true);
  theirs.child.kill();
});

test('テスト用の待ち受けは放置しても自分で終了する', { timeout: 10_000 }, async () => {
  const { child } = await listener(500);
  // A loaded runner can deliver the exit before the port line is handled.
  if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(child.exitCode, 1);
});

test('httpPostStatusSync returns null when nothing listens', async () => {
  const gone = await listener();
  gone.child.kill();
  await new Promise((resolve) => gone.child.once('exit', resolve));
  assert.equal(httpPostStatus(gone.port, '/agents/shutdown', 1_000), null);
  assert.equal(devStop.requestShutdown(gone.port, { httpPostStatus }), 'unreachable');
});

const parent = { pid: 100, ppid: 0, birth: '100', exe: 'node.exe' };
const child = { ...parent, pid: 200, ppid: parent.pid, birth: '200' };
const orphan = { ...parent, pid: 300, ppid: parent.pid, birth: '300' };
const grandchild = { ...orphan, ppid: child.pid };

for (const [scenario, file, initial, lateRead, unverifiedChild, stopped] of [
  ['バックエンドの再利用先が初回照会前に終了', 'backend.pid', [orphan], 0, orphan, []],
  ['画面サーバーの再利用先が初回照会前に終了', 'frontend.pid', [orphan], 0, orphan, []],
  ['起動元の再利用先が初回照会前に終了', 'dev.pid', [orphan], 0, orphan, []],
  ['把握済みの子の再利用先が残存掃除前に終了', 'dev.pid', [parent, child], 2, grandchild, [100]],
  ['把握済みの子の再利用先が最終照会前に終了', 'dev.pid', [parent, child], 3, grandchild, [100, 200]],
  ['親が終了しても把握済みの子は停止', 'dev.pid', [parent, child], 0, null, [100, 200]],
]) {
  test('親の PID 再利用と子の停止確認 ' + scenario, () => {
    const rows = new Map(initial.map((entry) => [entry.pid, entry]));
    const stopRequests = [], stops = [];
    const portReads = [];
    let reads = 0;
    const r = devStop.stopDevStack({ ports: [3001, 3000] }, {
      now: () => 0,
      readPidFile: (name) => name === file ? parent : null,
      readProcesses: () => {
        if (++reads === lateRead) {
          rows.delete(child.pid);
          rows.set(unverifiedChild.pid, unverifiedChild);
        }
        return [...rows.values()];
      },
      readListeners: (port) => { portReads.push(port); return []; },
      isStray: () => false,
      killPidFile: ({ pid }) => {
        stopRequests.push(pid);
        const result = rows.delete(pid) ? 'killed' : 'gone';
        if (result === 'killed') stops.push(pid);
        return { result, failed: false, targets: [{ pid, spec: 'pid-file', result, disposition: 'settled' }] };
      },
    });

    assert.ok(!stopRequests.includes(unverifiedChild?.pid), '親を確認できない子への停止要求');
    assert.deepEqual(stops, stopped);
    assert.deepEqual([...rows.values()], unverifiedChild ? [unverifiedChild] : []);
    assert.deepEqual(portReads, [3001, 3001, 3000]);
    assert.deepEqual(r.busyPorts, []);
    assert.equal(r.ok, !unverifiedChild);
    if (unverifiedChild) {
      const evidence = r.steps.filter((step) => step.step === 'confirm-processes').flatMap((step) => step.targets || []);
      assert.equal(evidence.find((target) => target.pid === unverifiedChild.pid)?.why, 'no-identity');
    }
  });
}
