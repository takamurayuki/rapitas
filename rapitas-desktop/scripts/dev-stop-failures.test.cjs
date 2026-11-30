/**
 * dev-stop failure tests
 *
 * Drives stopDevStack when a step throws or the budget runs out, and checks
 * that free ports alone never report success. Nothing here stops a real
 * process or port.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const devStop = require('./dev-stop.cjs');
const { world, BACKEND, FRONTEND } = require('./dev-stop-fixture.cjs');

const OPTS = { ports: [BACKEND, FRONTEND], requiredPorts: [BACKEND, FRONTEND], budgetMs: 30_000 };

test('a kill that throws is recorded, keeps its file and the stop goes on', () => {
  const w = world({ throwOn: ['frontend.pid'] });
  const r = devStop.stopDevStack(OPTS, w.deps);
  assert.match(r.steps.find((s) => s.step === 'stop frontend.pid').result, /^error kill failed/);
  assert.ok(!w.calls.includes('rm frontend.pid'));
  assert.ok(w.calls.includes('rm backend.pid'));
  assert.ok(w.calls.includes('kill-pid 301'), 'the port owner is still freed');
  assert.equal(w.alive(302), false);
  // The frontend shell (300) is still alive: free ports alone must not read as success.
  assert.equal(w.alive(300), true);
  assert.deepEqual(r.failedSteps, ['stop frontend.pid']);
  assert.equal(r.ok, false);
});

test('a PID file that cannot be removed does not end the stop', () => {
  const w = world();
  const removeFails = () => {
    throw new Error('EACCES: permission denied, unlink');
  };
  const r = devStop.stopDevStack(OPTS, { ...w.deps, removePidFile: removeFails });
  for (const pid of [100, 201, 202, 300, 301, 302]) assert.equal(w.alive(pid), false, `pid ${pid}`);
  assert.ok(w.calls.includes('sweep'));
  assert.match(r.steps.find((s) => s.step === 'remove dev.pid').result, /^error EACCES/);
  // Every process is stopped; only stale files remain, so the stop itself succeeded.
  assert.deepEqual(r.failedSteps, []);
  assert.equal(r.ok, true);
});

test('a stray sweep that throws is recorded and the ports are still checked', () => {
  const w = world({ files: { 'frontend.pid': null } });
  const sweepStrays = () => {
    throw new Error('CIM query failed');
  };
  const r = devStop.stopDevStack(OPTS, { ...w.deps, sweepStrays });
  assert.match(r.steps.find((s) => s.step === 'sweep-strays').result, /^error CIM/);
  assert.ok(w.calls.includes('kill-pid 301'));
  assert.deepEqual(r.failedSteps, ['sweep-strays']);
  assert.equal(r.ok, false);
});

test('free ports do not hide a process the stop failed to stop', () => {
  const jumpingClock = () => {
    let t = 0;
    return () => (t += 1_000);
  };
  const cases = [
    {
      name: 'the dev.js kill throws, so its watch and restart survive',
      over: { throwOn: ['dev.pid'] },
      deps: {},
      failed: ['stop-dev-js'],
    },
    {
      name: 'the stray sweep throws, so a port-less agent-worker may survive',
      over: {},
      deps: {
        sweepStrays: () => {
          throw new Error('CIM query failed');
        },
      },
      failed: ['sweep-strays'],
    },
    {
      name: 'the budget runs out before the PID-file trees are stopped',
      over: {},
      deps: { now: jumpingClock() },
      budgetMs: 1_500,
      failed: ['stop frontend.pid', 'stop backend.pid', 'sweep-strays'],
    },
  ];
  for (const c of cases) {
    const w = world(c.over);
    w.listening.clear(); // both ports already closed
    const r = devStop.stopDevStack(
      { ...OPTS, budgetMs: c.budgetMs ?? OPTS.budgetMs },
      { ...w.deps, ...c.deps },
    );
    assert.deepEqual(r.busyPorts, [], c.name);
    assert.deepEqual(r.failedSteps, c.failed, c.name);
    assert.equal(r.ok, false, c.name);
  }
});
