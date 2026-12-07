/**
 * process-kill/table/persistent-reader
 *
 * Keeps one long-lived PowerShell process-table reader per process and sends it
 * the async reads (table, resource, cpu) one at a time. When it is off, dead,
 * silent or broken, the affected read runs the old one-shot command once.
 * Not responsible for what it prints (reader-script.cjs) or parsing (callers).
 *
 * Why: each one-shot powershell.exe paid for start-up, a Defender (AMSI) scan,
 * a conhost and a new DCOM connection to WMI, ~20 times a minute (task 1682).
 */
'use strict';

const os = require('os');
const { childProcess, bindChildProcess } = require('./child-process.cjs');
const { READER_ARGS, normalizeRequest: normalize } = require('./reader-script.cjs');

const DEFAULTS = {
  maxReaderWaitMs: 8_000,
  timeoutsToKill: 3,
  recycleAfter: 200,
  recycleAfterMs: 30 * 60_000,
  failuresToHold: 3,
  holdMs: 60_000,
  now: () => Date.now(),
};

let config = { ...DEFAULTS };
let explicitEnabled = null;
let enabledByDefault = false;
let state = freshState();
let stats = { spawns: 0, staleDropped: 0, legacyCalls: 0 };

function freshState() {
  return { child: null, gen: 0, queue: [], inflight: null, nextId: 1, failures: 0, holdUntil: 0 };
}

/** Turn the reader on for this process (backend only; see child-process-binding.ts). */
function enableByDefault() {
  enabledByDefault = true;
}

/** @param {boolean | null} value - Force on/off (tests, measurement); null = default / 上書き */
function setPersistentReaderEnabled(value) {
  explicitEnabled = value === null ? null : Boolean(value);
}

/**
 * Off unless the backend enabled it, on Windows, outside NODE_ENV=test; so mocked
 * tests and node scripts (dev.js, run-checked) keep the one-shot path.
 *
 * @returns {boolean} Whether reads go through the reader / 有効なら true
 */
function isPersistentReaderEnabled() {
  if (explicitEnabled !== null) return explicitEnabled;
  return enabledByDefault && process.platform === 'win32' && process.env.NODE_ENV !== 'test';
}

/** @param {Partial<typeof DEFAULTS>} [opts] - Timing knobs (tests); unset keys use the defaults / 設定 */
function configurePersistentReader(opts = {}) {
  config = { ...DEFAULTS, ...opts };
}

/** @returns {{spawns: number, staleDropped: number, legacyCalls: number}} Counters / 計数 */
function getReaderStats() {
  return { ...stats };
}

/**
 * Start a reader process owned by `ownerPid`; it exits when stdin closes or
 * the owner exits.
 *
 * @param {number} ownerPid - Owner process / 持ち主の PID
 * @returns {import('child_process').ChildProcess} Reader / 読み取り役
 */
function spawnReaderChild(ownerPid) {
  const child = childProcess.spawn('powershell.exe', READER_ARGS, {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    cwd: os.tmpdir(),
  });
  // NOTE: Matches the one-shot cpu read, which ran at BELOW_NORMAL (libuv maps 10 to it).
  if (process.platform === 'win32' && child.pid) {
    try {
      os.setPriority(child.pid, 10);
    } catch {}
  }
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ owner: ownerPid }) + '\n');
  return child;
}

function inHold() {
  return config.now() < state.holdUntil;
}

function recordFailure() {
  state.failures += 1;
  if (state.failures >= config.failuresToHold) {
    state.failures = 0;
    state.holdUntil = config.now() + config.holdMs;
  }
}

function setRef(child, on) {
  const m = on ? 'ref' : 'unref';
  for (const h of [child, child.stdout, child.stdin]) if (h && typeof h[m] === 'function') h[m]();
}

/** Forget the current reader: later output from it is ignored, and stdin EOF ends it. */
function dropChild() {
  const child = state.child;
  if (!child) return null;
  state.gen += 1;
  state.child = null;
  child.stdout.removeAllListeners('data');
  child.removeAllListeners('exit');
  child.removeAllListeners('error');
  child.on('error', () => {});
  child.stdin.end(); // ending a closed pipe is a no-op; the error listener covers EPIPE
  return child;
}

/** Send every sent and queued request to the one-shot path. */
function drainToLegacy() {
  const jobs = [state.inflight, ...state.queue].filter(Boolean);
  state.inflight = null;
  state.queue = [];
  for (const job of jobs) runLegacy(job);
}

function ensureChild() {
  if (state.child) return true;
  let child;
  try {
    child = spawnReaderChild(process.pid);
  } catch {
    recordFailure();
    return false;
  }
  const gen = ++state.gen;
  stats.spawns += 1;
  Object.assign(state, { child, served: 0, startedAt: Date.now(), buf: '', answered: false });
  state.timeouts = 0;
  if (child.stdout.setEncoding) child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => gen === state.gen && onData(String(chunk)));
  child.on('exit', () => gen === state.gen && discard(state.answered ? 'exit-late' : 'exit'));
  child.on('error', () => gen === state.gen && discard('exit'));
  return true;
}

/** Drop a broken reader; its requests fall back. Only a timeout kills (by handle). */
function discard(reason) {
  const child = dropChild();
  if (!child) return;
  // ChildProcess#kill reports failure by its return value and does not throw.
  if (reason === 'timeout') child.kill();
  if (reason === 'exit' || reason === 'unparseable') recordFailure();
  drainToLegacy();
}

function onData(text) {
  state.buf += text;
  let nl;
  while (state.child && (nl = state.buf.indexOf('\n')) >= 0) {
    const line = state.buf.slice(0, nl).trim();
    state.buf = state.buf.slice(nl + 1);
    if (line) onLine(line);
  }
}

function onLine(line) {
  let msg = null;
  try {
    msg = JSON.parse(line);
  } catch {}
  if (!msg || typeof msg !== 'object' || !Number.isInteger(msg.id)) return discard('unparseable');
  const job = state.inflight;
  if (!job || msg.id !== job.id) return void (stats.staleDropped += 1);
  state.inflight = null;
  state.served += 1;
  state.answered = true;
  state.timeouts = 0;
  if (msg.ok === true && typeof msg.body === 'string') {
    state.failures = 0;
    const pid = state.child.pid;
    settle(job, () => job.resolve({ body: msg.body, pid, via: 'reader' }));
  } else {
    runLegacy(job);
  }
  pump();
}

function settle(job, fn) {
  if (job.settled) return;
  job.settled = true;
  clearTimeout(job.timer);
  fn();
}

function runLegacy(job) {
  settle(job, () => {
    stats.legacyCalls += 1;
    const remaining = Math.max(1, job.deadline - Date.now());
    Promise.resolve()
      .then(() => job.legacy(remaining))
      .then((r) => job.resolve({ body: r.body, pid: r.pid, via: 'legacy' }), job.reject);
  });
}

// NOTE: A late reader is usually just slow (WMI under load; its late answer is dropped as stale);
// killing it per timeout respawned powershell ~7/min (2026-12-07). Kill after timeoutsToKill in a row.
function onJobTimeout(job) {
  if (job.settled) return;
  const sent = state.inflight === job;
  if (sent) state.timeouts = (state.timeouts || 0) + 1;
  if (sent && state.timeouts >= config.timeoutsToKill) return discard('timeout');
  if (sent) state.inflight = null;
  else state.queue = state.queue.filter((j) => j !== job);
  runLegacy(job);
  pump();
}

function maybeRecycle() {
  if (!state.child || state.inflight || state.queue.length) return;
  const age = Date.now() - state.startedAt;
  if (state.served >= config.recycleAfter || age >= config.recycleAfterMs) dropChild();
}

/** The one place requests are sent; every state change ends here. */
function pump() {
  if (!state.inflight && state.queue.length) {
    if (inHold() || !ensureChild()) {
      drainToLegacy();
    } else {
      const job = state.queue.shift();
      job.id = state.nextId++;
      state.inflight = job;
      const { kind, pids, withPort, port } = job.request;
      try {
        state.child.stdin.write(JSON.stringify({ id: job.id, kind, pids, withPort, port }) + '\n');
      } catch {
        discard('exit');
      }
    }
  }
  maybeRecycle();
  if (state.child) setRef(state.child, Boolean(state.inflight || state.queue.length));
}

/**
 * Read through the reader, or once through `legacy` when it cannot answer.
 * The whole call stays within `timeoutMs`: the reader gets at most half of it
 * (and at most maxReaderWaitMs), queue time included; the rest is the fallback's.
 *
 * @param {{kind: 'table'|'resource'|'cpu', pids?: number[], withPort?: boolean, port?: number}} request - What to read / 読む内容
 * @param {(remainingMs: number) => Promise<{body: string, pid?: number}>} legacy - The old one-shot read / 従来の読み取り
 * @param {number} timeoutMs - Ceiling for the whole call / 呼び出し全体の上限
 * @returns {Promise<{body: string, pid?: number, via: 'reader'|'legacy'}>} Output / 出力
 */
function readWithReader(request, legacy, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const job = { request: normalize(request), legacy, deadline, resolve, reject };
    if (!job.request || !isPersistentReaderEnabled() || inHold()) return runLegacy(job);
    const budget = Math.max(1, Math.min(Math.floor(timeoutMs / 2), config.maxReaderWaitMs));
    job.timer = setTimeout(() => onJobTimeout(job), budget);
    state.queue.push(job);
    pump();
  });
}

/** Close the reader with EOF (it exits by itself); pending reads use the old path. */
function shutdownPersistentReader() {
  dropChild();
  drainToLegacy();
}

/** Shut down and forget every counter, override and hold (tests). */
function resetPersistentReader() {
  shutdownPersistentReader();
  state = { ...freshState(), gen: state.gen };
  stats = { spawns: 0, staleDropped: 0, legacyCalls: 0 };
  explicitEnabled = null;
  enabledByDefault = false;
  config = { ...DEFAULTS };
}

module.exports = {
  bindChildProcess,
  enableByDefault,
  setPersistentReaderEnabled,
  isPersistentReaderEnabled,
  configurePersistentReader,
  getReaderStats,
  spawnReaderChild,
  readWithReader,
  shutdownPersistentReader,
  resetPersistentReader,
};
