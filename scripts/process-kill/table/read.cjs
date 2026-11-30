/**
 * table/read
 *
 * Reads the OS process table (pid, parent pid, birth, executable name, command
 * line) for the whole machine or for a few PIDs. Not responsible for killing
 * anything — see table/kill.cjs.
 *
 * `birth` is the process creation time as UTC .NET ticks truncated to a
 * multiple of 10, the same unit runtime-process-snapshot.ts uses (CIM's
 * CreationDate only has microsecond precision). POSIX lstart values are
 * converted to the same unit so one comparison works everywhere.
 */
'use strict';

// NOTE: Looked up at call time. The backend binds its own `child_process`
// import (bindChildProcess) because bun's mock.module does not reach this
// file's require(); without the binding, backend tests that mock
// child_process would run a real PowerShell snapshot per call.
const realChildProcess = require('child_process');
let boundChildProcess = null;
const childProcess = {
  spawnSync: (...a) =>
    ((boundChildProcess && boundChildProcess.spawnSync) || realChildProcess.spawnSync)(...a),
  execFile: (...a) =>
    ((boundChildProcess && boundChildProcess.execFile) || realChildProcess.execFile)(...a),
};

/**
 * Use the caller's `child_process` module for every table read and kill.
 *
 * @param {{spawnSync?: Function, execFile?: Function} | null} impl - Module / モジュール
 */
function bindChildProcess(impl) {
  boundChildProcess = impl || null;
}

/** .NET ticks at 1970-01-01T00:00:00Z. */
const TICKS_AT_UNIX_EPOCH = 621355968000000000n;

/**
 * Convert epoch milliseconds to the birth unit.
 *
 * @param {number} ms - Epoch milliseconds / エポックミリ秒
 * @returns {string} Ticks as a decimal string / ticks の10進文字列
 */
function msToTicks(ms) {
  return (BigInt(Math.floor(ms)) * 10000n + TICKS_AT_UNIX_EPOCH).toString();
}

/**
 * Convert a birth value back to epoch milliseconds.
 *
 * @param {string} birth - Ticks string / ticks の10進文字列
 * @returns {number} Epoch ms, or NaN when the value is not ticks / エポックミリ秒
 */
function ticksToMs(birth) {
  if (!/^\d+$/.test(String(birth || ''))) return NaN;
  return Number((BigInt(birth) - TICKS_AT_UNIX_EPOCH) / 10000n);
}

// State 2 is Listen in MSFT_NetTCPConnection. An empty CIM result is successful.
const windowsPortOwners =
  "Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'LocalPort = 3001 AND State = 2' -ErrorAction Stop | ForEach-Object { [int]$_.OwningProcess }";

function windowsTableScript(pids, withPort) {
  const filter = pids && pids.length ? pids.map((p) => `ProcessId=${Number(p)}`).join(' OR ') : '';
  const query = filter
    ? `Get-CimInstance Win32_Process -Filter "${filter}"`
    : 'Get-CimInstance Win32_Process';
  const port = withPort
    ? `try { $port = @(${windowsPortOwners}); $portKnown = $true } catch {}`
    : '';
  return `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$rows = @(${query} | ForEach-Object {
  $b = ''
  if ($_.CreationDate) { $t = $_.CreationDate.ToUniversalTime().Ticks; $t -= $t % 10; $b = [string]$t }
  [pscustomobject]@{pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; birth=$b; exe=[string]$_.Name; cmd=[string]$_.CommandLine}
})
$port = @()
$portKnown = $false
${port}
@{rows=$rows; portOwners=$port; portOwnersKnown=$portKnown} | ConvertTo-Json -Depth 3 -Compress
`;
}

/**
 * Parse the Windows table script's output.
 *
 * @param {string} raw - JSON printed by the script / スクリプトの出力
 * @returns {{rows: Array<object>, portOwners: number[]}} Table / プロセス表
 * @throws {Error} When the output is not a complete table / 不完全な出力のとき
 */
function parseWindowsTable(raw) {
  const value = JSON.parse(String(raw || '').trim());
  const rows = value && value.rows === null ? [] : value && value.rows;
  if (!Array.isArray(rows)) throw new Error('Incomplete process table');
  const out = [];
  for (const r of rows) {
    if (!r || !Number.isInteger(r.pid)) throw new Error('Invalid process row');
    out.push({
      pid: r.pid,
      ppid: Number.isInteger(r.ppid) ? r.ppid : 0,
      birth: typeof r.birth === 'string' ? r.birth : '',
      exe: typeof r.exe === 'string' ? r.exe : '',
      cmd: typeof r.cmd === 'string' ? r.cmd : '',
    });
  }
  const validPorts = Array.isArray(value.portOwners) && value.portOwners.every(validPid);
  return {
    rows: out,
    portOwners: validPorts ? value.portOwners : [],
    portOwnersKnown: validPorts && value.portOwnersKnown === true,
  };
}

const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0;
const lsofArgs = ['-nP', '-t', '-iTCP:3001', '-sTCP:LISTEN'];

function parseLsof(code, stdout, stderr) {
  const raw = String(stdout || '').trim();
  const pids = raw ? raw.split(/\s+/).map(Number) : [];
  const known =
    !String(stderr || '').trim() &&
    ((code === 0 && pids.length > 0 && pids.every(validPid)) || (code === 1 && !raw));
  return { portOwners: known ? pids : [], portOwnersKnown: known };
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\S+)\s*(.*)$/;

/**
 * Parse `ps -A -o pid=,ppid=,lstart=,ucomm=,args=` output (LC_ALL=C).
 *
 * @param {string} raw - ps output / ps の出力
 * @returns {{rows: Array<object>, portOwners: number[]}} Table / プロセス表
 */
function parsePosixTable(raw) {
  const rows = [];
  for (const line of String(raw || '').split('\n')) {
    const m = PS_LINE.exec(line);
    if (!m) continue;
    const ms = Date.parse(m[3].replace(/\s+/g, ' '));
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      birth: Number.isFinite(ms) ? msToTicks(ms) : '',
      exe: m[4],
      cmd: m[5] || m[4],
    });
  }
  return { rows, portOwners: [] };
}

function posixArgs(pids) {
  const fields = ['-o', 'pid=,ppid=,lstart=,ucomm=,args='];
  return pids && pids.length ? ['-p', pids.join(','), ...fields] : ['-A', ...fields];
}

const PS_ENV = { ...process.env, LC_ALL: 'C' };

/**
 * Read the process table synchronously (for exit handlers and sync callers).
 *
 * @param {{pids?: number[], withPort?: boolean, timeoutMs?: number}} [opts] - Scope / 取得範囲
 * @returns {{rows: Array<object>, portOwners: number[]}} Table / プロセス表
 * @throws {Error} When the table cannot be read / 取得に失敗したとき
 */
function readTableSync(opts = {}) {
  const timeout = opts.timeoutMs || 15_000;
  const deadline = Date.now() + timeout;
  if (process.platform === 'win32') {
    const r = childProcess.spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', windowsTableScript(opts.pids, opts.withPort)],
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
    );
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
 * Read the process table without blocking the event loop.
 *
 * @param {{pids?: number[], withPort?: boolean, timeoutMs?: number}} [opts] - Scope / 取得範囲
 * @returns {Promise<{rows: Array<object>, portOwners: number[]}>} Table / プロセス表
 */
async function readTable(opts = {}) {
  const timeout = opts.timeoutMs || 15_000;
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
