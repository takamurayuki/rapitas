/**
 * identity-reader.test
 *
 * Task 1865: under bun test the persistent reader is off, so every spawned
 * child's identity read started its own powershell.exe. Identity reads may use
 * the reader when the process's `child_process` is the real one. Uses a fake
 * spawn / execFile, so it runs on every OS without starting PowerShell.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const reader = require('./persistent-reader.cjs');
const { readTable } = require('./read.cjs');
const { bindChildProcess } = require('./child-process.cjs');
const spawns = require('../spawn-registry.cjs');
const { readIdentity } = require('../verified-kill.cjs');

// Required per test, so each row fails on its own when the module is missing.
const enablement = () => require('./reader-enablement.cjs');

const envBefore = process.env.NODE_ENV;
let keepAlive;

// `exe` names who answered: the reader or the one-shot read.
const body = (pids, exe) =>
  JSON.stringify({
    rows: pids.map((pid) => ({ pid, ppid: 1, birth: '6390', exe, cmd: 'x' })),
    portOwners: [],
    portOwnersKnown: false,
  });

// Off Windows the one-shot read of a disabled reader is `ps`.
const oneShotOutput = (file) =>
  file === 'ps'
    ? [5, 6].map((pid) => `${pid} 1 Mon Dec  7 10:00:00 2026 legacy x`).join('\n')
    : body([5, 6], 'legacy');

/** Fake child_process: reader children answer through `fx.behave`. */
function fake() {
  const fx = {
    spawns: [],
    execFiles: [],
    behave: (req, child) => child.reply({ id: req.id, ok: true, body: body(req.pids, 'reader') }),
    legacy: (cb, file) => setImmediate(() => cb(null, oneShotOutput(file), '')),
  };
  fx.impl = {
    spawn: () => {
      const child = new EventEmitter();
      child.pid = 2_000_000_000 + fx.spawns.length;
      child.writes = [];
      child.kill = () => {};
      child.stdout = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.end = () => {};
      child.stdin.write = (text) => {
        const msg = JSON.parse(String(text).trim());
        if ('id' in msg) {
          child.writes.push(msg);
          setImmediate(() => fx.behave(msg, child));
        }
        return true;
      };
      child.reply = (obj) => child.stdout.emit('data', JSON.stringify(obj) + '\n');
      fx.spawns.push(child);
      return child;
    },
    execFile: (file, args, options, cb) => {
      fx.execFiles.push({ file, timeout: options.timeout, at: Date.now() });
      fx.legacy(cb, file);
      return { pid: 7000 };
    },
  };
  return fx;
}

/**
 * The state of a backend test process: binding done, NODE_ENV=test, and the
 * preload's registration unless `register` is false.
 */
function setup({ register = true, enable = true, platform = 'win32', config = {} } = {}) {
  const fx = fake();
  bindChildProcess(fx.impl);
  reader.resetPersistentReader();
  if (enable) reader.enableByDefault();
  if (register) enablement().allowIdentityReader(fx.impl, { platform });
  reader.configurePersistentReader({ startupGraceMs: 0, coalesceMs: 0, ...config });
  return fx;
}

const identityTable = (pids) => readTable({ pids, timeoutMs: 5000, identity: true });

test.before(() => {
  process.env.NODE_ENV = 'test';
  // The batch timer is unref'd; keep the loop alive until it fires.
  keepAlive = setInterval(() => {}, 1000);
});

test.after(() => {
  clearInterval(keepAlive);
  if (envBefore === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = envBefore;
});

test.afterEach(() => {
  reader.resetPersistentReader();
  bindChildProcess(null);
});

test('登録が無ければ身元の読み取りは一回きり', async () => {
  const fx = setup({ register: false });
  assert.equal((await spawns.readIdentityBatched(5)).exe, 'legacy');
  assert.equal(fx.spawns.length, 0);
  enablement().allowIdentityReader(fx.impl, { platform: 'win32' });
  assert.equal((await spawns.readIdentityBatched(5)).exe, 'reader');
  assert.equal(fx.execFiles.length, 1);
});

test('整数でない PID はリーダーを使わない', async () => {
  const fx = setup();
  await identityTable([Number.NaN]);
  assert.equal(fx.spawns.length, 0);
  assert.equal(fx.execFiles.length, 1);
  await identityTable([5]);
  assert.equal(fx.spawns.length, 1);
});

test('無応答なら予算の半分で一回きりに戻る', async () => {
  const fx = setup();
  fx.behave = () => {};
  const started = Date.now();
  assert.equal((await identityTable([5])).rows[0].exe, 'legacy');
  assert.equal(fx.spawns.length, 1);
  const waited = fx.execFiles[0].at - started;
  assert.ok(waited >= 2400 && waited < 4500, `waited ${waited}`);
  assert.ok(fx.execFiles[0].timeout <= 2600, `left ${fx.execFiles[0].timeout}`);
});

test('同じ束の身元読み取りは1回の要求になる', async () => {
  const fx = setup();
  const [a, b] = await Promise.all([spawns.readIdentityBatched(5), spawns.readIdentityBatched(6)]);
  assert.deepEqual([a.pid, a.exe, b.pid, b.exe], [5, 'reader', 6, 'reader']);
  assert.equal(fx.spawns.length, 1);
  assert.equal(fx.spawns[0].writes.length, 1);
  assert.deepEqual(fx.spawns[0].writes[0].pids, [5, 6]);
  assert.equal(fx.execFiles.length, 0);
});

test('終了後に届いた身元は採用しない', async () => {
  const fx = setup();
  const child = Object.assign(new EventEmitter(), { pid: 5, exitCode: null, signalCode: null });
  fx.behave = (req, readerChild) => {
    child.emit('exit', 0, null);
    readerChild.reply({ id: req.id, ok: true, body: body(req.pids, 'reader') });
  };
  assert.equal(await spawns.recordSpawnIdentity(child), null);
  assert.equal(fx.spawns.length, 1);
  const record = spawns.getSpawnIdentity(child);
  assert.deepEqual([record.state, record.why], ['gone', 'child-gone-before-read']);
});

test('win32 以外では無効', () => {
  setup({ platform: 'linux' });
  assert.equal(enablement().isIdentityReaderEnabled(), false);
  setup();
  assert.equal(enablement().isIdentityReaderEnabled(), true);
});

test('片方だけの差し替えでも無効', () => {
  const fx = setup();
  const other = () => {};
  bindChildProcess({ spawn: other, execFile: fx.impl.execFile });
  assert.equal(enablement().isIdentityReaderEnabled(), false);
  bindChildProcess({ spawn: fx.impl.spawn, execFile: other });
  assert.equal(enablement().isIdentityReaderEnabled(), false);
  bindChildProcess({ spawn: fx.impl.spawn, execFile: fx.impl.execFile });
  assert.equal(enablement().isIdentityReaderEnabled(), true);
});

test('稼働中の差し替え後は一回きりに戻る', async () => {
  const fx = setup();
  assert.equal((await identityTable([5])).rows[0].exe, 'reader');
  const mocked = fake();
  bindChildProcess({ spawn: fx.impl.spawn, execFile: mocked.impl.execFile });
  assert.equal((await identityTable([5])).rows[0].exe, 'legacy');
  assert.equal(mocked.execFiles.length, 1);
  assert.equal(fx.spawns[0].writes.length, 1);
});

test('明示の無効指定が優先する', async () => {
  const fx = setup();
  assert.equal(enablement().isIdentityReaderEnabled(), true);
  reader.setPersistentReaderEnabled(false);
  assert.equal(enablement().isIdentityReaderEnabled(), false);
  await identityTable([5]);
  assert.equal(fx.spawns.length, 0);
});

test('enableByDefault 前は無効', () => {
  setup({ enable: false });
  assert.equal(enablement().isIdentityReaderEnabled(), false);
  reader.enableByDefault();
  assert.equal(enablement().isIdentityReaderEnabled(), true);
});

const UNUSABLE = [
  [
    '起動失敗',
    (fx) => {
      fx.impl.spawn = () => {
        fx.failedSpawns = (fx.failedSpawns || 0) + 1;
        throw new Error('ENOENT');
      };
      enablement().allowIdentityReader(fx.impl, { platform: 'win32' });
    },
  ],
  ['途中終了', (fx) => (fx.behave = (req, child) => child.emit('exit', 1, null))],
  ['無応答', (fx) => (fx.behave = () => {})],
  ['ok:false', (fx) => (fx.behave = (req, child) => child.reply({ id: req.id, ok: false }))],
  ['解析不能', (fx) => (fx.behave = (req, child) => child.stdout.emit('data', 'not json\n'))],
];
for (const [name, breakReader] of UNUSABLE) {
  test(`リーダーが使えないとき一回きりに戻る: ${name}`, async () => {
    const fx = setup({ config: { maxReaderWaitMs: 50 } });
    breakReader(fx);
    assert.equal((await spawns.readIdentityBatched(5)).exe, 'legacy');
    assert.equal(fx.spawns.length + (fx.failedSpawns || 0), 1, 'the reader was tried');
    assert.equal(fx.execFiles.length, 1);
  });
}

test('退避も失敗したら reject する', async () => {
  const fx = setup();
  fx.behave = (req, child) => child.emit('exit', 1, null);
  fx.legacy = (cb) => setImmediate(() => cb(new Error('legacy failed'), '', ''));
  await assert.rejects(spawns.readIdentityBatched(5), /legacy failed/);
  assert.equal(fx.spawns.length, 1);
});

test('readIdentity も身元の経路を通る', async () => {
  const fx = setup();
  assert.equal((await readIdentity(5)).exe, 'reader');
  assert.equal(fx.spawns.length, 1);
  assert.equal(fx.execFiles.length, 0);
});

test('身元以外の読み取りは一回きりのまま', async () => {
  const fx = setup();
  assert.equal(enablement().isIdentityReaderEnabled(), true);
  await readTable({ pids: [5], timeoutMs: 5000 });
  assert.equal(fx.spawns.length, 0);
});

test('本番の既定では両方の判定が同じ値', () => {
  setup({ register: false });
  process.env.NODE_ENV = 'production';
  try {
    assert.equal(reader.isPersistentReaderEnabled(), process.platform === 'win32');
    assert.equal(enablement().isIdentityReaderEnabled(), reader.isPersistentReaderEnabled());
  } finally {
    process.env.NODE_ENV = 'test';
  }
});
