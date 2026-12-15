/**
 * owner-watch tests
 *
 * The owner token round trip, environment hand-off, and the gone/reused
 * decision. No timers or real processes: the scheduler and reader are fakes.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ow = require('./owner-watch.cjs');

const OWNER = { pid: 38140, birth: '639000000000000000', exe: 'node.exe' };

function watch(reads) {
  const gone = [];
  const w = ow.createOwnerWatch({
    owner: OWNER,
    readIdentity: async () => {
      const next = reads.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    onGone: (reason) => gone.push(reason),
    schedule: () => () => {},
  });
  return { w, gone };
}

test('token round trip and malformed tokens mean no owner', () => {
  assert.deepEqual(ow.parseOwnerToken(ow.formatOwnerToken(OWNER)), OWNER);
  for (const bad of [undefined, '', 'x:1', '0:5:node.exe', '12', '12:', '5:6'])
    assert.equal(ow.parseOwnerToken(bad), null);
});

test('takeOwnerFromEnv removes the variable so children do not inherit it', () => {
  const env = { RAPITAS_DEV_OWNER: '5:6:node.exe', OTHER: 'x' };
  assert.deepEqual(ow.takeOwnerFromEnv(env), { pid: 5, birth: '6', exe: 'node.exe' });
  assert.equal('RAPITAS_DEV_OWNER' in env, false);
  assert.equal(ow.takeOwnerFromEnv({}), null);
});

test('buildOwnedEnv sets the token, or clears a stale one when unknown', () => {
  assert.equal(ow.buildOwnedEnv({ A: '1' }, '5:6').RAPITAS_DEV_OWNER, '5:6');
  assert.equal('RAPITAS_DEV_OWNER' in ow.buildOwnedEnv({ RAPITAS_DEV_OWNER: '1:2' }, null), false);
});

test('two consecutive absences mean gone', async () => {
  const { w, gone } = watch([null, null]);
  await w.tick();
  assert.deepEqual(gone, []);
  await w.tick();
  assert.deepEqual(gone, ['owner-gone']);
});

test('a reused PID (different birth) counts as gone', async () => {
  // 2 s later: outside the 1 s tolerance.
  const other = { birth: '639000000020000000', exe: 'node.exe' };
  const { w, gone } = watch([other, other]);
  await w.tick();
  await w.tick();
  assert.deepEqual(gone, ['owner-pid-reused']);
});

test('read failures are not counted and a live owner resets the count', async () => {
  const { w, gone } = watch([
    null,
    new Error('timeout'),
    { birth: OWNER.birth, exe: 'node.exe' },
    null,
    new Error('t'),
  ]);
  for (let i = 0; i < 5; i++) await w.tick();
  assert.deepEqual(gone, []);
  assert.equal(w.misses(), 1);
});

test('same birth but another executable is a reused PID too', async () => {
  const { w, gone } = watch([
    { birth: OWNER.birth, exe: 'notepad.exe' },
    { birth: OWNER.birth, exe: 'notepad.exe' },
  ]);
  await w.tick();
  await w.tick();
  assert.deepEqual(gone, ['owner-pid-reused']);
});

test('a birth within 1 s with the same exe is still the owner', async () => {
  const { w, gone } = watch([
    { birth: '639000000009000000', exe: 'NODE.EXE' },
    { birth: '639000000009000000', exe: 'node' },
  ]);
  await w.tick();
  await w.tick();
  assert.deepEqual(gone, []);
});

function probedWatch(alive, reads) {
  const gone = [];
  let readCalls = 0;
  const w = ow.createOwnerWatch({
    owner: OWNER,
    isAlive: () => alive.shift(),
    readIdentity: async () => {
      readCalls++;
      return reads.shift();
    },
    onGone: (reason) => gone.push(reason),
    schedule: () => () => {},
  });
  return { w, gone, readCalls: () => readCalls };
}

test('a PID the OS reports absent is a miss without reading the process table', async () => {
  const { w, gone, readCalls } = probedWatch([false, false], []);
  await w.tick();
  await w.tick();
  assert.deepEqual(gone, ['owner-gone']);
  assert.equal(readCalls(), 0);
});

test('a live PID is confirmed by the table only every Nth tick', async () => {
  const live = { birth: OWNER.birth, exe: 'node.exe' };
  const n = ow.IDENTITY_CHECK_EVERY;
  const { w, gone, readCalls } = probedWatch(Array(2 * n).fill(true), Array(2).fill(live));
  for (let i = 0; i < 2 * n; i++) await w.tick();
  assert.deepEqual(gone, []);
  assert.equal(readCalls(), 2);
});

test('a reused PID is still caught on the confirming read', async () => {
  const other = { birth: '639000000020000000', exe: 'node.exe' };
  const n = ow.IDENTITY_CHECK_EVERY;
  const { w, gone } = probedWatch(Array(2 * n).fill(true), [other, other]);
  for (let i = 0; i < 2 * n; i++) await w.tick();
  assert.deepEqual(gone, ['owner-pid-reused']);
});

test('probePidAlive reads the OS: this process is alive, a free PID is not', () => {
  assert.equal(ow.probePidAlive(process.pid), true);
  assert.equal(ow.probePidAlive(2 ** 30), false);
});
