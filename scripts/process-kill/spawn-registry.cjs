/**
 * spawn-registry
 *
 * Records the exact identity ({pid, birth, exe}) of each child right after it
 * is spawned, so a later kill can prove the PID still belongs to that child.
 * Not responsible for killing.
 *
 * Why exact, not a time window: a PID reused inside a spawn window passed the
 * old check (task 1575, Q1). On Windows a PID is not reused while a handle to
 * the process is open, and the parent's ChildProcess holds one until the
 * child's `exit` event. An identity read before `exit` is therefore the
 * child's own; a read that finishes after `exit` is discarded (`gone`).
 */
'use strict';

const table = require('./process-table.cjs');

/** Reads requested within this window share one process-table read. */
const READ_BATCH_MS = 200;
/** Ceiling on one blocking (sync) read. */
const READ_TIMEOUT_MS = 5_000;
// NOTE: A one-shot PowerShell table read takes ~3.5 s on a Windows host with Defender active, and the
// persistent reader gets at most half the ceiling before the one-shot fallback gets the rest. At 5 s the
// fallback had ~2.5 s, the read failed (identity-read-failed) and a timeout kill left the grandchild
// unresolved (task 1912). Async reads do not block the caller, so the ceiling can be generous; the kill
// waits at most IDENTITY_WAIT_MS for it.
const READ_ASYNC_TIMEOUT_MS = 15_000;

const records = new WeakMap();
const byPid = new Map();
const BY_PID_LIMIT = 2000;

let batch = null;

/**
 * Read several identities with one table read (requests within 200 ms).
 *
 * @param {number} pid - Process id / PID
 * @param {object} [deps] - Test injection: readTable / テスト用の注入
 * @returns {Promise<{pid: number, birth: string, exe: string} | null>} Identity / 身元
 */
function readIdentityBatched(pid, deps = {}) {
  const read = deps.readTable || table.readTable;
  if (!batch || batch.read !== read) {
    const current = { read, pids: new Set(), waiters: [] };
    batch = current;
    const timer = setTimeout(() => {
      if (batch === current) batch = null;
      const pids = [...current.pids];
      read({ pids, timeoutMs: READ_ASYNC_TIMEOUT_MS, identity: true }).then(
        (t) => {
          const rows = new Map((t.rows || []).map((r) => [r.pid, r]));
          for (const w of current.waiters) {
            const r = rows.get(w.pid);
            w.resolve(r ? { pid: r.pid, birth: r.birth, exe: r.exe } : null);
          }
        },
        (err) => {
          for (const w of current.waiters) w.reject(err);
        },
      );
    }, READ_BATCH_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  const mine = batch;
  mine.pids.add(pid);
  return new Promise((resolve, reject) => mine.waiters.push({ pid, resolve, reject }));
}

function hasExited(child) {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  );
}

function track(child, entry) {
  records.set(child, entry);
  byPid.set(child.pid, entry);
  if (byPid.size > BY_PID_LIMIT) byPid.delete(byPid.keys().next().value);
  watchExit(child, entry);
}

function watchExit(child, entry) {
  if (typeof child.once === 'function') {
    child.once('exit', () => {
      entry.exited = true;
      if (entry.state === 'ready') entry.state = 'gone';
      if (byPid.get(child.pid) === entry) byPid.delete(child.pid);
    });
  }
}

function adopt(child, entry, row) {
  if (entry.exited || hasExited(child)) {
    entry.state = 'gone';
    entry.why = 'child-gone-before-read';
    return null;
  }
  if (!row || !row.birth) {
    entry.state = 'failed';
    entry.why = 'no-spawn-identity';
    return null;
  }
  entry.state = 'ready';
  entry.identity = { pid: child.pid, birth: String(row.birth), exe: String(row.exe || '') };
  return entry.identity;
}

/**
 * Start reading a just-spawned child's identity in the background. Call right
 * after spawn(); never blocks the caller.
 *
 * @param {object} child - ChildProcess / 子プロセス
 * @param {{read?: (pid: number) => Promise<object | null>}} [deps] - Reader override / 読み取りの差し替え
 * @returns {Promise<object | null> | null} Pending identity / 記録中の身元
 */
function recordSpawnIdentity(child, deps = {}) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return null;
  const entry = { state: 'pending', identity: null, why: null, exited: false, promise: null };
  track(child, entry);
  const read = deps.read || ((pid) => readIdentityBatched(pid));
  let pending;
  try {
    pending = Promise.resolve(read(child.pid));
  } catch (err) {
    pending = Promise.reject(err);
  }
  entry.promise = pending.then(
    (row) => adopt(child, entry, row),
    () => {
      entry.state = 'failed';
      entry.why = 'identity-read-failed';
      return null;
    },
  );
  return entry.promise;
}

/**
 * Synchronous {@link recordSpawnIdentity}, for dev.js and other scripts.
 *
 * @param {object} child - ChildProcess / 子プロセス
 * @param {(pid: number) => object | null} [read] - Sync reader / 同期の読み取り
 * @returns {object | null} Identity / 身元
 */
function recordSpawnIdentitySync(child, read) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return null;
  const entry = { state: 'pending', identity: null, why: null, exited: false, promise: null };
  track(child, entry);
  let row = null;
  try {
    row = (read || defaultReadSync)(child.pid);
  } catch {
    entry.state = 'failed';
    entry.why = 'identity-read-failed';
    entry.promise = Promise.resolve(null);
    return null;
  }
  const identity = adopt(child, entry, row);
  entry.promise = Promise.resolve(identity);
  return identity;
}

function defaultReadSync(pid) {
  const t = table.readTableSync({ pids: [pid], timeoutMs: READ_TIMEOUT_MS });
  return (t.rows || []).find((r) => r.pid === pid) || null;
}

/**
 * The record for a child: state and, when ready, its exact identity.
 *
 * @param {object} child - ChildProcess / 子プロセス
 * @returns {{state: string, identity: object | null, why: string | null} | null} Record / 記録
 */
function getSpawnIdentity(child) {
  const e = child && records.get(child);
  return e ? { state: e.state, identity: e.identity, why: e.why } : null;
}

/**
 * Wait (bounded) for a child's identity read to finish.
 *
 * @param {object} child - ChildProcess / 子プロセス
 * @param {number} waitMs - Ceiling / 上限
 * @returns {Promise<{identity: object | null, why: string | null}>} Outcome / 結果
 */
async function awaitSpawnIdentity(child, waitMs) {
  const e = child && records.get(child);
  if (!e) return { identity: null, why: 'no-spawn-identity' };
  if (e.state === 'pending') {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), waitMs);
    });
    const r = await Promise.race([e.promise, timeout]);
    clearTimeout(timer);
    if (r === 'timeout') return { identity: null, why: 'identity-pending-timeout' };
  }
  if (e.state === 'ready') return { identity: e.identity, why: null };
  return {
    identity: null,
    why: e.why || (e.state === 'gone' ? 'child-gone-before-read' : 'no-spawn-identity'),
  };
}

/**
 * The record for a pid whose child is still running (pending or ready), so a
 * PID file written right after spawn can wait for the identity.
 *
 * @param {number} pid - Process id / PID
 * @returns {{state: string, identity: object | null, why: string | null, promise: Promise<object | null>} | null} Record / 記録
 */
function spawnRecordForPid(pid) {
  const e = byPid.get(pid);
  return e ? { state: e.state, identity: e.identity, why: e.why, promise: e.promise } : null;
}

/**
 * Exact identity recorded for a child (or a pid), or null when none is ready.
 *
 * @param {object | number} childOrPid - ChildProcess or pid / 子プロセスか PID
 * @returns {{pid: number, birth: string, exe: string} | null} Identity / 身元
 */
function spawnIdentity(childOrPid) {
  if (childOrPid && typeof childOrPid === 'object') {
    const e = records.get(childOrPid);
    return e && e.state === 'ready' ? e.identity : null;
  }
  const e = byPid.get(childOrPid);
  return e && e.state === 'ready' ? e.identity : null;
}

module.exports = {
  READ_BATCH_MS,
  READ_TIMEOUT_MS,
  READ_ASYNC_TIMEOUT_MS,
  readIdentityBatched,
  recordSpawnIdentity,
  recordSpawnIdentitySync,
  getSpawnIdentity,
  awaitSpawnIdentity,
  spawnIdentity,
  spawnRecordForPid,
};
