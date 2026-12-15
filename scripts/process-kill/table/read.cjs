/**
 * process-kill/table/read
 *
 * Reads the OS process table (pid, parent pid, birth, executable name, command
 * line) for the whole machine or for a few PIDs. Not responsible for parsing
 * (parse.cjs) or for kills (kill.cjs).
 */
'use strict';

const { childProcess, bindChildProcess } = require('./child-process.cjs');
const {
  isPersistentReaderEnabled,
  readWithReader,
  getCoalesceMs,
} = require('./persistent-reader.cjs');
const { isIdentityReaderEnabled } = require('./reader-enablement.cjs');
const { coalesce } = require('./coalesce.cjs');
const { bump, noteOneShotFailure } = require('./reader-stats.cjs');
const {
  TICKS_AT_UNIX_EPOCH,
  msToTicks,
  ticksToMs,
  windowsPortOwners,
  windowsTableScript,
  parseWindowsTable,
  lsofArgs,
  parseLsof,
  parsePosixTable,
  posixArgs,
} = require('./parse.cjs');

const PS_ENV = { ...process.env, LC_ALL: 'C' };

/**
 * Read the process table synchronously (for exit handlers and sync callers).
 *
 * @param {{pids?: number[], withPort?: boolean, timeoutMs?: number}} [opts] - Scope / 取得範囲
 * @returns {{rows: Array<object>, portOwners: number[]}} Table / プロセス表
 * @throws {Error} When the table cannot be read / 取得に失敗したとき
 */
function readTableSync(opts = {}) {
  // Counted before the launch, so a failed spawn is counted too.
  bump(opts.pids && opts.pids.length ? 'syncPid' : 'syncFull');
  const timeout = opts.timeoutMs || 15_000;
  const deadline = Date.now() + timeout;
  if (process.platform === 'win32') {
    const r = childProcess.spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', windowsTableScript(opts.pids, opts.withPort)],
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
    );
    noteOneShotFailure(r.error);
    if (r.error) throw describeReadError(r.error, 'spawn', r);
    if (r.status !== 0) {
      const failed = new Error(`process table failed: ${String(r.stderr).trim()}`);
      throw describeReadError(failed, 'exit', r);
    }
    try {
      return parseWindowsTable(r.stdout);
    } catch (e) {
      throw describeReadError(e, 'parse', r);
    }
  }
  const r = childProcess.spawnSync('ps', posixArgs(opts.pids), {
    encoding: 'utf8',
    timeout,
    env: PS_ENV,
  });
  noteOneShotFailure(r.error);
  if (r.error) throw describeReadError(r.error, 'spawn', r);
  // ps exits 1 when -p names only dead PIDs; that is an empty table, not a failure.
  if (r.status !== 0 && !(opts.pids && r.status === 1))
    throw describeReadError(new Error('ps failed'), 'exit', r);
  const result = parsePosixTable(r.stdout);
  const left = deadline - Date.now();
  if (!opts.withPort || left <= 0) return result;
  const port = childProcess.spawnSync('lsof', lsofArgs, { encoding: 'utf8', timeout: left });
  return { ...result, ...parseLsof(port.status, port.stdout, port.stderr) };
}

/**
 * Add what the child process reported to a failed read's error, so the caller
 * can log why it failed (task 1637).
 *
 * @param {Error} err - Error to enrich / 付加先の例外
 * @param {'spawn' | 'exit' | 'parse'} kind - Stage that failed / 失敗した段階
 * @param {{signal?: string, status?: number, stderr?: string, stdout?: string}} r - spawnSync result / 実行結果
 * @returns {Error} The same error / 同じ例外
 */
function describeReadError(err, kind, r) {
  return Object.assign(err, {
    tableFailureKind: kind,
    signal: r.signal ?? null,
    status: r.status ?? null,
    stderr: String(r.stderr ?? ''),
    stdoutLength: String(r.stdout ?? '').length,
  });
}

/**
 * The one-shot Windows read: one powershell.exe per call (the old path, and
 * the persistent reader's fallback).
 *
 * @param {{pids?: number[], withPort?: boolean}} opts - Scope / 取得範囲
 * @param {number} timeout - Ceiling / 上限
 * @returns {Promise<{body: string, pid?: number}>} Script output / 出力
 */
function readWindowsOnce(opts, timeout) {
  return new Promise((resolve, reject) => {
    const child = childProcess.execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', windowsTableScript(opts.pids, opts.withPort)],
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) =>
        err ? reject(err) : resolve({ body: String(stdout), pid: child && child.pid }),
    );
  });
}

/**
 * Read through the persistent reader. Overlapping full-table reads with the same
 * scope and ceiling share one read; the window comes out of that ceiling.
 *
 * @param {{pids?: number[], withPort?: boolean, identity?: boolean}} opts - Scope / 取得範囲
 * @param {number} timeout - Ceiling for the whole call / 呼び出し全体の上限
 * @returns {Promise<string>} Script output / 出力
 */
function readReaderBody(opts, timeout) {
  const scope = { pids: opts.pids || [], withPort: !!opts.withPort };
  const read = async (ceiling) => {
    const request = { kind: 'table', ...scope, port: 3001 };
    const legacy = (left) => readWindowsOnce(scope, left);
    return (await readWithReader(request, legacy, ceiling, { identity: opts.identity })).body;
  };
  const windowMs = getCoalesceMs();
  if (scope.pids.length || windowMs <= 0 || timeout <= windowMs * 2) return read(timeout);
  return coalesce(`${scope.withPort}:${timeout}`, windowMs, () => read(timeout - windowMs));
}

/**
 * Read the process table without blocking the event loop.
 *
 * @param {{pids?: number[], withPort?: boolean, timeoutMs?: number, identity?: boolean}} [opts]
 *   - Scope; `identity` marks a spawn identity read / 取得範囲と身元の読み取りの指定
 * @returns {Promise<{rows: Array<object>, portOwners: number[]}>} Table / プロセス表
 */
async function readTable(opts = {}) {
  const timeout = opts.timeoutMs || 15_000;
  const useReader = opts.identity ? isIdentityReaderEnabled() : isPersistentReaderEnabled();
  if (useReader) return parseWindowsTable(await readReaderBody(opts, timeout));
  const deadline = Date.now() + timeout;
  const result = await new Promise((resolve, reject) => {
    const done = (parse) => (err, stdout) => {
      if (err && !(opts.pids && err.code === 1 && process.platform !== 'win32')) return reject(err);
      try {
        resolve(parse(stdout));
      } catch (e) {
        reject(e);
      }
    };
    if (process.platform === 'win32') {
      childProcess.execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', windowsTableScript(opts.pids, opts.withPort)],
        { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
        done(parseWindowsTable),
      );
    } else {
      childProcess.execFile(
        'ps',
        posixArgs(opts.pids),
        { encoding: 'utf8', timeout, env: PS_ENV },
        done(parsePosixTable),
      );
    }
  });
  const left = deadline - Date.now();
  if (process.platform === 'win32' || !opts.withPort || left <= 0) return result;
  const ports = await new Promise((resolve) => {
    childProcess.execFile('lsof', lsofArgs, { timeout: left }, (err, stdout, stderr) => {
      resolve(parseLsof(err ? err.code : 0, stdout, stderr));
    });
  });
  return { ...result, ...ports };
}

module.exports = {
  childProcess,
  windowsPortOwners,
  bindChildProcess,
  TICKS_AT_UNIX_EPOCH,
  msToTicks,
  ticksToMs,
  parseWindowsTable,
  parsePosixTable,
  readTableSync,
  readTable,
};
