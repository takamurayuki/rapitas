#!/usr/bin/env node
/**
 * run-checked.idle.test.cjs
 *
 * 2026-11-28: a verifier ran the whole backend suite through run-checked, four
 * files at a time. Four `bun test` runs printed their file header and then
 * nothing for 12 minutes, and run-checked waited on them forever (no timeout
 * by default), so the verify phase stalled. A command that stays silent past
 * the idle limit is now stopped with exit 124.
 * These tests use real processes; the vm decision tests are in
 * run-checked.idle-decisions.test.cjs.
 * Run with: node --test scripts/run-checked.idle.test.cjs
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  NODE,
  run,
  stopSilent,
  stillAlive,
  assertStopped,
} = require('./run-checked.idle.test-support.cjs');

test('a command silent past the idle limit is stopped with exit 124', () => {
  // Task 1575 (Q3): the silent node is really stopped, by identity and audited,
  // and is not left running after the wrapper exits.
  assertStopped(stopSilent());
});

test('a slow full process-table read still stops the silent command', () => {
  // Task 1649: the full read alone took over 3 s on the Windows CI runner; with
  // a 5 s stop budget a 6 s read left the command running (table-unavailable).
  assertStopped(
    stopSilent({
      nodeArgs: ['--require', '<preload>'],
      env: { RC_TEST_TABLE_MODE: 'delay-full', RC_TEST_TABLE_DELAY_MS: '6000' },
    }),
  );
});

test('an unreadable process table stops nothing and still exits 124', () => {
  const r = stopSilent({
    nodeArgs: ['--require', '<preload>'],
    env: { RC_TEST_TABLE_MODE: 'fail-full' },
  });
  assert.equal(r.status, 124, r.diagnosis);
  assert.match(r.stdout, /exitCode=124 \(idle\)/, r.diagnosis);
  assert.ok(r.identity, `identity.json was not written\n${r.diagnosis}`);
  assert.ok(
    r.targets.some((t) => t.result === 'unresolved' && t.why === 'table-unavailable'),
    r.diagnosis,
  );
  assert.equal(
    r.targets.some((t) => t.result === 'killed'),
    false,
    r.diagnosis,
  );
  // NOTE: Left running on purpose; the fixture exits by itself after 30 s.
  assert.equal(stillAlive(r.identity), true, r.diagnosis);
});

test('a slow identity query in the fixture still finishes before the idle stop', () => {
  // Task 1649: identity.json was missing (ENOENT) when the fixture's identity
  // query outlasted the 8 s idle limit, which counts from spawn.
  assertStopped(
    stopSilent({
      fixtureArgs: '--require "<preload>"',
      env: { RC_TEST_TABLE_MODE: 'delay-any', RC_TEST_TABLE_DELAY_MS: '10000' },
    }),
  );
});

test('a transient failure of the fixture identity read does not end it early', () => {
  // Task 1693: one failed identity query made the fixture exit 1 before it
  // printed its header (PR #1844, 2026-12-01); run-checked only returned that 1.
  assertStopped(
    stopSilent({
      fixtureArgs: '--require "<preload>"',
      env: { RC_TEST_TABLE_MODE: 'fail-pid-once' },
    }),
  );
});

test('a command that keeps printing is not stopped by the idle limit', () => {
  // NOTE: Limit is 100x the print interval so a slow runner cannot reach it; the boundary itself is pinned with a fake clock in run-checked.idle-decisions.test.cjs.
  const chatty = `${NODE} -e "setInterval(()=>console.log(Date.now()),100),setTimeout(()=>process.exit(0),1500)"`;
  const { status, stdout } = run(['--idle-timeout-ms', '10000', '--', chatty]);
  assert.equal(status, 0);
  assert.match(stdout, /exitCode=0/);
});

test('the idle limit is on by default and 0 turns it off', () => {
  const { status } = run(['--idle-timeout-ms', '0', '--', `${NODE} -e "setTimeout(()=>{},300)"`]);
  assert.equal(status, 0);
  const bad = run(['--idle-timeout-ms', 'NaN', '--', `${NODE} -e "0"`]);
  assert.equal(bad.status, 2);
});
