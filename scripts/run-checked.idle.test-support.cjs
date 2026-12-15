/**
 * run-checked.idle.test-support.cjs
 *
 * Helpers for run-checked.idle.test.cjs: real-process runner, process-table
 * preload, silent fixture and stop assertions. Contains no tests.
 */
'use strict';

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
 * fails it as a timeout, `fail-pid-once` fails only the first PID-targeted read, `delay-any` delays every table read. The stop script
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
let failedOnce = false;
const failPidOnce = (file, args) =>
  mode === 'fail-pid-once' && !failedOnce && isRead(file, args) && !isFull(file, args) && (failedOnce = true);
const hit = (file, args) => (mode === 'delay-any' ? isRead(file, args) : isFull(file, args));
const timedOut = (file) => Object.assign(new Error('spawnSync ' + file + ' ETIMEDOUT'), { code: 'ETIMEDOUT' });
const limitOf = (opts) => (opts && opts.timeout) || Infinity;
const rest = (opts, limit) => (Number.isFinite(limit) ? { ...opts, timeout: Math.max(1, limit - delay) } : opts);
require(${tablePath}).bindChildProcess({
  spawnSync(file, args, opts) {
    if (failPidOnce(file, args)) return { error: timedOut(file) };
    if (!hit(file, args)) return cp.spawnSync(file, args, opts);
    const limit = limitOf(opts);
    if (mode === 'fail-full') return { error: timedOut(file) };
    const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    if (delay >= limit) return wait(limit), { error: timedOut(file) };
    wait(delay);
    return cp.spawnSync(file, args, rest(opts, limit));
  },
  execFile(file, args, opts, cb) {
    if (failPidOnce(file, args)) return setImmediate(() => cb(timedOut(file), '', ''));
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
 * NOTE: A failed identity query is retried every second until a 60 s deadline
 * (task 1693, PR #1844: one failure ended the fixture with exit 1).
 * The identity query is async and the fixture prints `init` every second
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
const fs = require('node:fs');
const progress = setInterval(() => console.log('init'), 1000);
const deadline = Date.now() + 60000;
const attempt = () => vk.readTable({ pids: [process.pid], timeoutMs: 15000 }).then((t) => {
  const row = (t.rows || []).find((r) => r.pid === process.pid);
  if (!row?.birth || !row.exe || !row.cmd) throw new Error('missing process identity');
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(row));
  clearInterval(progress);
  console.log('header:' + process.pid);
  setTimeout(() => {}, 30000);
}).catch((err) => {
  if (Date.now() >= deadline) { console.error(String(err)); process.exit(1); }
  setTimeout(attempt, 1000);
});
attempt();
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
    `audit=${JSON.stringify(targets.map(({ spec, pid, result: r, why, protection }) => ({ spec, pid, r, why, protection })))}`,
    `stdout=${String(result.stdout).slice(-1500)}`,
    `stderr=${String(result.stderr).slice(-1500)}`,
  ].join('\n');
  return { ...result, identity, targets, diagnosis, preload };
}

/** True when a process with exactly this identity is still alive. */
function stillAlive(identity) {
  // One CIM query can time out on a slow runner; a read that keeps failing still throws.
  let after;
  for (let attempt = 1; ; attempt++) {
    try {
      after = vk.readTableSync({ pids: [identity.pid] });
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
    }
  }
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
module.exports = { NODE, run, stopSilent, stillAlive, assertStopped };
