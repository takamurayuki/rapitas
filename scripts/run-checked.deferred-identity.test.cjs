/**
 * run-checked.deferred-identity.test
 *
 * Pins when run-checked reads the identity of the command it spawned: not for a
 * command that ends quickly, and exactly once for one that keeps running.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  IDENTITY_READ_DELAY_MS,
  deferIdentityRead,
} = require('./run-checked/deferred-identity.cjs');

/** A scheduler that runs nothing until `fire()` is called. */
function fakeScheduler() {
  const timers = [];
  return {
    schedule: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel: (timer) => {
      timer.cancelled = true;
    },
    fire: () => {
      for (const t of timers) if (!t.cancelled) t.fn();
    },
    timers,
  };
}

function running() {
  return { pid: 4321, exitCode: null, signalCode: null };
}

test('a command that ends before the delay never has its identity read', () => {
  const s = fakeScheduler();
  const reads = [];
  const handle = deferIdentityRead(running(), (c) => reads.push(c.pid), s);
  assert.equal(reads.length, 0, 'nothing is read at spawn time');
  assert.equal(s.timers[0].ms, IDENTITY_READ_DELAY_MS);
  handle.cancel();
  s.fire();
  assert.equal(reads.length, 0, 'a cancelled read never runs');
});

test('a command still running after the delay is read exactly once', () => {
  const s = fakeScheduler();
  const reads = [];
  const child = running();
  deferIdentityRead(child, (c) => reads.push(c.pid), s);
  s.fire();
  s.fire();
  assert.deepEqual(reads, [4321]);
});

test('a command that exited before the timer fired is not read', () => {
  const s = fakeScheduler();
  const reads = [];
  const child = running();
  deferIdentityRead(child, (c) => reads.push(c.pid), s);
  child.exitCode = 0;
  s.fire();
  assert.equal(reads.length, 0);

  const killed = running();
  deferIdentityRead(killed, (c) => reads.push(c.pid), s);
  killed.signalCode = 'SIGTERM';
  s.fire();
  assert.equal(reads.length, 0);
});

test('a child without a pid schedules nothing', () => {
  const s = fakeScheduler();
  const handle = deferIdentityRead({ pid: undefined }, () => assert.fail('must not read'), s);
  assert.equal(s.timers.length, 0);
  handle.cancel();
});

test('a failing read does not throw out of the timer', () => {
  const s = fakeScheduler();
  deferIdentityRead(
    running(),
    () => {
      throw new Error('table unavailable');
    },
    s,
  );
  assert.doesNotThrow(() => s.fire());
});

test('the delay covers the short commands that made up most runs', () => {
  // Measured 2026-12-20 over 131 runs: p50 0.8 s, 87% finished within 10 s.
  assert.equal(IDENTITY_READ_DELAY_MS, 10_000);
});
