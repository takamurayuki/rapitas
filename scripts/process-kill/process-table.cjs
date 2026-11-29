/**
 * process-table
 *
 * Reads the OS process table (pid, parent pid, birth, executable name, command
 * line) for the whole machine or for a few PIDs, and executes handle-verified
 * kills. Not responsible for deciding WHAT may be killed — see
 * verified-kill.cjs (`decideKillTargets`).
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
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`process table failed: ${String(r.stderr).trim()}`);
    return parseWindowsTable(r.stdout);
  }
  const r = childProcess.spawnSync('ps', posixArgs(opts.pids), {
    encoding: 'utf8',
    timeout,
    env: PS_ENV,
  });
  if (r.error) throw r.error;
  // ps exits 1 when -p names only dead PIDs; that is an empty table, not a failure.
  if (r.status !== 0 && !(opts.pids && r.status === 1)) throw new Error('ps failed');
  const result = parsePosixTable(r.stdout);
  const left = deadline - Date.now();
  if (!opts.withPort || left <= 0) return result;
  const port = childProcess.spawnSync('lsof', lsofArgs, { encoding: 'utf8', timeout: left });
  return { ...result, ...parseLsof(port.status, port.stdout, port.stderr) };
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

function windowsKillScript(targets, opts = {}) {
  const safeExe = (e) => String(e || '').replace(/'/g, "''");
  const identityResult = opts.unresolvedIdentity ? 'unresolved' : 'refused';
  const readPortOwners = `
  try {
    $owners = @(${windowsPortOwners})
    if (@($owners | Where-Object { $_ -le 0 }).Count) { throw 'Invalid port owner' }
  } catch { $portCheckFailed = $true }`;
  const portCheck = opts.requirePortOwners
    ? `
  if ($portCheckFailed) {
    $out += [pscustomobject]@{pid=$h[0]; result='unresolved'; why='port-owners-unavailable'}
    $p.Dispose()
    continue
  }
    if ($owners -contains $h[0]) {
      $out += [pscustomobject]@{pid=$h[0]; result='refused'; why='protected-backend'}
      $p.Dispose()
      continue
    }`
    : '';
  const list = targets
    .map((t) => `@{pid=${Number(t.pid)}; birth='${t.birth}'; exe='${safeExe(t.exe)}'}`)
    .join(',');
  // A held handle keeps Windows from reusing the PID, so the birth check and
  // Kill() below refer to the same process. No /T: the tree was decided already.
  return `
$ErrorActionPreference='Stop'
$out = @()
$held = @()
foreach ($t in @(${list})) {
  $p = $null
  try { $p = [System.Diagnostics.Process]::GetProcessById($t.pid) } catch { $out += [pscustomobject]@{pid=$t.pid; result='gone'}; continue }
  try {
    $null = $p.Handle
    $b = $p.StartTime.ToUniversalTime().Ticks; $b -= $b % 10
    $d = [math]::Abs([decimal]$b - [decimal]$t.birth)
    $why = if ($d -gt ${opts.strictBirth ? 0 : 10000000}) { 'birth-mismatch' }
      elseif (!$t.exe -or !$p.ProcessName) { 'missing-exe' }
      elseif ($p.ProcessName -ne $t.exe) { 'exe-mismatch' }
    if ($why) { $out += [pscustomobject]@{pid=$t.pid; result='${identityResult}'; why=$why}; $p.Dispose() }
    else { $held += ,@($t.pid, $p) }
  } catch { $out += [pscustomobject]@{pid=$t.pid; result='refused'; why=('handle-failed: ' + [string]$_.Exception.Message)}; $p.Dispose() }
}
# Deepest first: a parent killed first can take its job-object children down,
# and those then fail Kill() with access denied while exiting.
[array]::Reverse($held)
$portCheckFailed = $false
${opts.requirePortOwners && !opts.recheckPortPerTarget ? `if ($held.Count) { ${readPortOwners} }` : ''}
foreach ($h in $held) {
  $p = $h[1]
  ${opts.requirePortOwners && opts.recheckPortPerTarget ? `if (!$portCheckFailed) { ${readPortOwners} }` : ''}
  ${portCheck}
  try { $p.Kill(); $out += [pscustomobject]@{pid=$h[0]; result='killed'} }
  catch {
    if ($p.HasExited) { $out += [pscustomobject]@{pid=$h[0]; result='gone'} }
    else { $out += [pscustomobject]@{pid=$h[0]; result='refused'; why=('kill-failed: ' + [string]$_.Exception.Message)} }
  }
  finally { $p.Dispose() }
}
ConvertTo-Json -InputObject $out -Compress -Depth 3
`;
}

function windowsKillArgs(targets, opts) {
  return ['-NoProfile', '-NonInteractive', '-Command', windowsKillScript(targets, opts)];
}

function killCommand(targets, opts) {
  if (process.platform === 'win32')
    return ['powershell.exe', ...windowsKillArgs(targets, opts)].join(' ');
  return targets.map((target) => `kill -s SIGKILL ${target.pid}`).join('\n');
}
function parseKillOutput(raw, targets) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw || '').trim() || '[]');
  } catch {
    parsed = [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const byPid = new Map(rows.filter(Boolean).map((r) => [Number(r.pid), r]));
  return targets.map((t) => {
    const r = byPid.get(Number(t.pid));
    if (!r) return { pid: t.pid, result: 'refused', why: 'no-kill-result' };
    return { pid: t.pid, result: r.result, ...(r.why ? { why: String(r.why) } : {}) };
  });
}

function posixKillOne(target, tbl, opts) {
  if (opts.requirePortOwners && tbl?.portOwnersKnown !== true)
    return { pid: target.pid, result: 'unresolved', why: 'port-owners-unavailable' };
  if (!tbl) return { pid: target.pid, result: 'refused', why: 'reread-failed' };
  if (opts.requirePortOwners && tbl.portOwners.includes(target.pid))
    return { pid: target.pid, result: 'refused', why: 'protected-backend' };
  const row = tbl.rows.find((candidate) => candidate.pid === target.pid);
  if (!row) return { pid: target.pid, result: 'gone' };
  const drift =
    /^\d+$/.test(row.birth) && /^\d+$/.test(String(target.birth))
      ? BigInt(row.birth) - BigInt(target.birth)
      : null;
  const sameExe =
    !target.exe ||
    String(row.exe)
      .toLowerCase()
      .replace(/\.exe$/, '') === target.exe;
  if (drift !== 0n || !sameExe)
    return {
      pid: target.pid,
      result: opts.unresolvedIdentity ? 'unresolved' : 'refused',
      why: 'identity-changed',
    };
  try {
    process.kill(target.pid, 'SIGKILL');
    return { pid: target.pid, result: 'killed' };
  } catch (e) {
    return e && e.code === 'ESRCH'
      ? { pid: target.pid, result: 'gone' }
      : { pid: target.pid, result: 'refused', why: `kill-failed: ${e && e.message}` };
  }
}

/**
 * Kill exactly the given (pid, birth) pairs, re-checking birth right before the
 * kill. Synchronous.
 *
 * @param {Array<{pid: number, birth: string}>} targets - Verified identities / 照合済みの身元
 * @param {number} [timeoutMs] - Ceiling / 上限
 * @returns {Array<{pid: number, result: string, why?: string}>} Outcome per pid / PID ごとの結果
 */
function executeKillsSync(targets, timeoutMs = 15_000, opts = {}) {
  if (targets.length === 0) return [];
  if (process.platform === 'win32') {
    const r = childProcess.spawnSync('powershell.exe', windowsKillArgs(targets, opts), {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
    });
    if (r.error)
      return targets.map((t) => ({ pid: t.pid, result: 'refused', why: 'kill-timeout' }));
    return parseKillOutput(r.stdout, targets);
  }
  const deadline = Date.now() + timeoutMs;
  return targets.map((t) => {
    let tbl;
    try {
      if (Date.now() < deadline)
        tbl = readTableSync({
          pids: [t.pid],
          withPort: opts.requirePortOwners,
          timeoutMs: deadline - Date.now(),
        });
    } catch {}
    return posixKillOne(t, Date.now() < deadline ? tbl : null, opts);
  });
}

/**
 * Async variant of {@link executeKillsSync}.
 *
 * @param {Array<{pid: number, birth: string}>} targets - Verified identities / 照合済みの身元
 * @param {number} [timeoutMs] - Ceiling / 上限
 * @returns {Promise<Array<{pid: number, result: string, why?: string}>>} Outcomes / 結果
 */
async function executeKills(targets, timeoutMs = 15_000, opts = {}) {
  if (targets.length === 0) return [];
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      childProcess.execFile(
        'powershell.exe',
        windowsKillArgs(targets, opts),
        { encoding: 'utf8', windowsHide: true, timeout: timeoutMs },
        (err, stdout) => {
          if (err && !stdout)
            return resolve(
              targets.map((t) => ({ pid: t.pid, result: 'refused', why: 'kill-timeout' })),
            );
          resolve(parseKillOutput(stdout, targets));
        },
      );
    });
  }
  const out = [];
  const deadline = Date.now() + timeoutMs;
  for (const t of targets) {
    let tbl;
    try {
      if (Date.now() < deadline)
        tbl = await readTable({
          pids: [t.pid],
          withPort: opts.requirePortOwners,
          timeoutMs: deadline - Date.now(),
        });
    } catch {}
    out.push(posixKillOne(t, Date.now() < deadline ? tbl : null, opts));
  }
  return out;
}

module.exports = {
  bindChildProcess,
  TICKS_AT_UNIX_EPOCH,
  msToTicks,
  ticksToMs,
  parseWindowsTable,
  parsePosixTable,
  readTableSync,
  readTable,
  executeKillsSync,
  executeKills,
  killCommand,
  windowsKillScript,
};
