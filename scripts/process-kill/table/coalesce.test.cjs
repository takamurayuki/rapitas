/**
 * coalesce.test
 *
 * Task 1840: full-table reads that overlap within coalesceMs cost one read, and
 * the synchronous one-shots are counted. Uses a fake child_process, so it runs
 * on every OS without starting PowerShell.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const reader = require('./persistent-reader.cjs');
const { readTable, readTableSync } = require('./read.cjs');
const { bindChildProcess } = require('./child-process.cjs');

const BODY = JSON.stringify({
  rows: [{ pid: 200, ppid: 1, birth: '6390', exe: 'x.exe', cmd: 'x' }],
  portOwners: [],
  portOwnersKnown: true,
});

let fx;
const answer = (req) =>
  fx.child.stdout.emit('data', `{"id":${req.id},"ok":true,"body":${JSON.stringify(BODY)}}\n`);

function fakeReader() {
  const quiet = { ref() {}, unref() {} };
  const child = Object.assign(new EventEmitter(), quiet, { pid: 2_000_000_000, kill() {} });
  child.stdout = Object.assign(new EventEmitter(), quiet, { setEncoding() {} });
  child.stdin = Object.assign(new EventEmitter(), quiet, {
    end() {},
    write(text) {
      const msg = JSON.parse(text);
      if ('id' in msg) {
        fx.sent.push(msg);
        setImmediate(() => fx.behave(msg));
      }
      return true;
    },
  });
  fx.child = child;
  return child;
}

test.beforeEach(() => {
  fx = { sent: [], behave: answer, legacy: 0, sync: 0 };
  bindChildProcess({
    spawn: fakeReader,
    execFile: (file, args, o, cb) => {
      fx.legacy += 1;
      setImmediate(() => cb(new Error('legacy failed'), '', ''));
      return { pid: 7000 };
    },
    spawnSync: () => {
      fx.sync += 1;
      return { error: new Error('spawn failed'), status: null };
    },
  });
  reader.resetPersistentReader();
  reader.setPersistentReaderEnabled(true);
});

test.afterEach(() => {
  reader.resetPersistentReader();
  bindChildProcess(null);
});

const coalesced = () => reader.getReaderStats().coalesced;

test('overlapping full-table reads share one read', async () => {
  const scopes = [{}, { pids: [] }, {}, { pids: [] }, { pids: undefined }];
  const tables = await Promise.all(scopes.map((scope) => readTable(scope)));
  assert.equal(fx.sent.length, 1);
  assert.equal(coalesced(), 4);
  for (const t of tables) assert.equal(t.rows[0].pid, 200);
  // Each caller parses for itself, so one caller's edits cannot reach another.
  assert.notEqual(tables[0].rows, tables[1].rows);
});

test('different requests are not merged', async () => {
  await Promise.all([
    readTable({}),
    readTable({}),
    readTable({ withPort: true }),
    readTable({ timeoutMs: 9000 }),
    readTable({ pids: [5] }),
    readTable({ pids: [5] }),
  ]);
  assert.equal(fx.sent.length, 5);
  assert.equal(coalesced(), 1);
});

test('a short timeout skips coalescing', async () => {
  await Promise.all([readTable({ timeoutMs: 400 }), readTable({ timeoutMs: 400 })]);
  assert.equal(fx.sent.length, 2);
  assert.equal(coalesced(), 0);
  await Promise.all([readTable({ timeoutMs: 401 }), readTable({ timeoutMs: 401 })]);
  assert.equal(fx.sent.length, 3);
  assert.equal(coalesced(), 1);
});

test('a request after the read was sent starts a new read', async () => {
  const held = [];
  fx.behave = (req) => held.push(req);
  const first = readTable({});
  while (held.length === 0) await new Promise((r) => setTimeout(r, 5));
  const later = [readTable({}), readTable({})];
  fx.behave = answer;
  answer(held[0]);
  await Promise.all([first, ...later]);
  assert.equal(fx.sent.length, 2);
  assert.equal(coalesced(), 1);
});

test('a failed shared read rejects every caller', async () => {
  fx.behave = () => fx.child.emit('exit', 1, null);
  const results = await Promise.allSettled([readTable({}), readTable({}), readTable({})]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['rejected', 'rejected', 'rejected'],
  );
  assert.equal(fx.legacy, 1);
  fx.behave = answer;
  assert.equal((await readTable({})).rows[0].pid, 200);
});

test('reset releases the callers still waiting for the window', async () => {
  const waiting = Promise.allSettled([readTable({}), readTable({})]);
  reader.resetPersistentReader();
  const results = await waiting;
  assert.equal(results.length, 2);
  assert.equal(fx.legacy, 1);
});

// execFile reports its timeout as `killed`, spawnSync as ETIMEDOUT.
const ONE_SHOT_FAILURES = [
  ['an async one-shot that times out', { killed: true, signal: 'SIGTERM' }, 1],
  ['an async one-shot that fails for another reason', { code: 1, killed: false }, 0],
];
for (const [name, props, expected] of ONE_SHOT_FAILURES) {
  test(`${name} adds ${expected} to oneShotTimeouts`, async () => {
    const failure = Object.assign(new Error('one-shot'), props);
    await assert.rejects(
      reader.readWithReader({ kind: 'bad' }, () => Promise.reject(failure), 1000),
      /one-shot/,
    );
    assert.equal(reader.getReaderStats().oneShotTimeouts, expected);
  });
}

// readTableSync runs powershell.exe or ps; both branches are checked on every OS,
// because the Linux CI runner and a Windows workstation each take only one.
for (const platform of ['win32', 'linux']) {
  test(`a sync one-shot that times out is counted on ${platform}`, (t) => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...real, value: platform });
    t.after(() => Object.defineProperty(process, 'platform', real));
    const failure = Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' });
    bindChildProcess({ spawnSync: () => ({ error: failure, status: null }) });
    assert.throws(() => readTableSync(), /ETIMEDOUT/);
    assert.equal(reader.getReaderStats().oneShotTimeouts, 1);
  });
}

test('sync one-shots are counted by scope', () => {
  assert.throws(() => readTableSync(), /spawn failed/);
  assert.throws(() => readTableSync({ pids: [] }), /spawn failed/);
  assert.throws(() => readTableSync({ pids: [5] }), /spawn failed/);
  assert.equal(fx.sync, 3);
  assert.equal(reader.getReaderStats().syncFull, 2);
  assert.equal(reader.getReaderStats().syncPid, 1);
});
