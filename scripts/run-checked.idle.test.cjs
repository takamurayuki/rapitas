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
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vk = require('./process-kill/verified-kill.cjs');

const SCRIPT = path.join(__dirname, 'run-checked.cjs');
const NODE = JSON.stringify(process.execPath);

function run(args, env = process.env, timeout = 15000, nodeArgs = []) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-idle-'));
  return spawnSync(process.execPath, [...nodeArgs, SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout,
    env,
  });
}

/**
 * Write a preload that slows or fails process-table reads in the process it is
 * `--require`d into, through process-table's bindChildProcess. Modes (env
 * RC_TEST_TABLE_MODE): `delay-full` delays the full-table read, `fail-full`
 * fails it as a timeout, `delay-any` delays every table read. The stop script
 * is never touched: it has no `Win32_Process`, and PID reads carry `-Filter`
 * (Windows) or `-p` (POSIX).
 *
 * @param {string} dir - Directory to write it in / 書き出し先
 * @returns {string} Preload path / 事前読み込みのパス
 */
function writeTablePreload(dir) {
  const file = path.join(dir, 'slow-table.cjs');
  const tablePath = JSON.stringify(require.resolve('./process-kill/process-table.cjs'));
  fs.writeFileSync(
    file,
    `
const cp = require('node:child_process');
const mode = process.env.RC_TEST_TABLE_MODE;
const delay = Number(process.env.RC_TEST_TABLE_DELAY_MS || 0);
const text = (args) => (args || []).join(' ');
const isRead = (file, args) => file === 'ps' || /Win32_Process/.test(text(args));
const isFull = (file, args) =>
  file === 'ps' ? (args || []).includes('-A') : isRead(file, args) && !/Win32_Process -Filter/.test(text(args));
const hit = (file, args) => (mode === 'delay-any' ? isRead(file, args) : isFull(file, args));
const timedOut = (file) => Object.assign(new Error('spawnSync ' + file + ' ETIMEDOUT'), { code: 'ETIMEDOUT' });
const limitOf = (opts) => (opts && opts.timeout) || Infinity;
const rest = (opts, limit) => (Number.isFinite(limit) ? { ...opts, timeout: Math.max(1, limit - delay) } : opts);
require(${tablePath}).bindChildProcess({
  spawnSync(file, args, opts) {
    if (!hit(file, args)) return cp.spawnSync(file, args, opts);
    const limit = limitOf(opts);
    if (mode === 'fail-full') return { error: timedOut(file) };
    const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    if (delay >= limit) return wait(limit), { error: timedOut(file) };
    wait(delay);
    return cp.spawnSync(file, args, rest(opts, limit));
  },
  execFile(file, args, opts, cb) {
    if (!hit(file, args)) return cp.execFile(file, args, opts, cb);
    const limit = limitOf(opts);
    if (mode === 'fail-full') return setImmediate(() => cb(timedOut(file), '', ''));
    if (delay >= limit) return setTimeout(() => cb(timedOut(file), '', ''), limit);
    setTimeout(() => cp.execFile(file, args, rest(opts, limit), cb), delay);
  },
});
`,
  );
  return file;
}

/**
 * Write a fixture that records its own identity to identity.json, prints
 * `header:<pid>` and then stays silent for 30 s.
 *
 * NOTE: The identity query is async and the fixture prints `init` every second
 * until it finishes. It was a sync query (up to 8 s) before the first output,
 * and the idle limit counts from spawn, so a slow CIM query on the Windows CI
 * runner stopped the fixture before identity.json existed (ENOENT, PR #1809,
 * 2026-11-30, task 1649).
 *
 * @param {string} dir - Directory to write it in / 書き出し先
 * @returns {{fixture: string, record: string}} Paths / パス
 */
function writeSilentFixture(dir) {
  const record = path.join(dir, 'identity.json');
  const fixture = path.join(dir, 'silent.cjs');
  fs.writeFileSync(
    fixture,
    `
const vk = require(${JSON.stringify(require.resolve('./process-kill/verified-kill.cjs'))});
const progress = setInterval(() => console.log('init'), 1000);
vk.readTable({ pids: [process.pid], timeoutMs: 20000 }).then((t) => {
  const row = (t.rows || []).find((r) => r.pid === process.pid);
  if (!row?.birth || !row.exe || !row.cmd) throw new Error('missing process identity');
  require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(row));
  clearInterval(progress);
  console.log('header:' + process.pid);
  setTimeout(() => {}, 30000);
}).catch((err) => { console.error(String(err)); process.exit(1); });
`,
  );
  return { fixture, record };
}

/** Every audit target run-checked wrote under `dir`. */
function auditTargets(dir) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ndjson'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n'))
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.source === 'run-checked')
    .flatMap((e) => e.targets);
}

/**
 * Run a silent fixture through run-checked with an 8 s idle limit.
 *
 * @param {{env?: object, nodeArgs?: string[], fixtureArgs?: string}} [opts] - Options / 設定
 * @returns {object} Run result, identity, audit targets and a diagnosis / 実行結果
 */
function stopSilent({ env = {}, nodeArgs = [], fixtureArgs = '' } = {}) {
  const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-checked-idle-audit-'));
  const { fixture, record } = writeSilentFixture(auditDir);
  const preload = writeTablePreload(auditDir);
  const command = `${NODE} ${fixtureArgs.replace('<preload>', preload)} "${fixture}"`;
  const result = run(
    ['--idle-timeout-ms', '8000', '--', command],
    { ...process.env, RAPITAS_KILL_AUDIT_DIR: auditDir, ...env },
    90000,
    nodeArgs.map((a) => a.replace('<preload>', preload)),
  );
  const targets = auditTargets(auditDir);
  const identity = fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf8')) : null;
  // Shown on failure so a CI run tells which stop path (table-unavailable,
  // budget-exceeded, no-identity, kill-timeout ...) left the process behind.
  const diagnosis = [
    `status=${result.status} identity=${JSON.stringify(identity)}`,
    `audit=${JSON.stringify(targets.map(({ spec, pid, result: r, why }) => ({ spec, pid, r, why })))}`,
    `stdout=${String(result.stdout).slice(-1500)}`,
    `stderr=${String(result.stderr).slice(-1500)}`,
  ].join('\n');
  return { ...result, identity, targets, diagnosis, preload };
}

/** True when a process with exactly this identity is still alive. */
function stillAlive(identity) {
  const after = vk.readTableSync({ pids: [identity.pid] });
  return after.rows.some(
    (row) => row.pid === identity.pid && vk.identityMismatch(identity, row, true) === null,
  );
}

function assertStopped(r) {
  assert.equal(r.status, 124, r.diagnosis);
  assert.match(r.stdout, /no output for 8000ms/, r.diagnosis);
  assert.match(r.stdout, /exitCode=124 \(idle\)/, r.diagnosis);
  assert.ok(r.identity, `identity.json was not written\n${r.diagnosis}`);
  assert.match(r.stdout, new RegExp(`header:${r.identity.pid}\\b`), r.diagnosis);
  assert.equal(stillAlive(r.identity), false, `the silent fixture survived\n${r.diagnosis}`);
  assert.ok(
    r.targets.some(
      (t) =>
        t.pid === r.identity.pid &&
        t.birth === r.identity.birth &&
        vk.normExe(t.name) === vk.normExe(r.identity.exe) &&
        t.result === 'killed',
    ),
    r.diagnosis,
  );
}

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

test('a command that keeps printing is not stopped by the idle limit', () => {
  const chatty = `${NODE} -e "setInterval(()=>console.log(Date.now()),200),setTimeout(()=>process.exit(0),1500)"`;
  const { status, stdout } = run(['--idle-timeout-ms', '600', '--', chatty]);
  assert.equal(status, 0);
  assert.match(stdout, /exitCode=0/);
});

test('the idle limit is on by default and 0 turns it off', () => {
  const { status } = run(['--idle-timeout-ms', '0', '--', `${NODE} -e "setTimeout(()=>{},300)"`]);
  assert.equal(status, 0);
  const bad = run(['--idle-timeout-ms', 'NaN', '--', `${NODE} -e "0"`]);
  assert.equal(bad.status, 2);
});
