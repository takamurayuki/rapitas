/**
 * process-kill/table/parse
 *
 * Builds the process-table PowerShell / ps commands and parses their output.
 * Not responsible for running them (read.cjs) or for kills (process-table.cjs).
 *
 * `birth` is the process creation time as UTC .NET ticks truncated to a
 * multiple of 10, the same unit runtime-process-snapshot.ts uses (CIM's
 * CreationDate only has microsecond precision). POSIX lstart values are
 * converted to the same unit so one comparison works everywhere.
 */
'use strict';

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

/**
 * PowerShell that lists the PIDs listening on a TCP port. State 2 is Listen in
 * MSFT_NetTCPConnection; an empty CIM result is successful.
 *
 * @param {number|string} port - A port number, or a PowerShell `[int]` variable
 *   such as `$portNum` (the persistent reader) / ポート番号か PowerShell の変数
 * @param {string} [cimArgs] - Extra arguments such as `@cs` / 追加の引数
 * @returns {string} PowerShell pipeline / PowerShell のパイプライン
 */
function portOwnersQuery(port, cimArgs) {
  const filter =
    typeof port === 'number'
      ? `'LocalPort = ${port} AND State = 2'`
      : `"LocalPort = ${port} AND State = 2"`;
  const extra = cimArgs ? ` ${cimArgs}` : '';
  return `Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter ${filter} -ErrorAction Stop${extra} | ForEach-Object { [int]$_.OwningProcess }`;
}

// NOTE: The kill script embeds this exact text; it must not change.
const windowsPortOwners = portOwnersQuery(3001, '');

/**
 * One-shot PowerShell that prints the table as JSON.
 *
 * @param {number[]} [pids] - PIDs to read, all when empty / 対象 PID（空なら全件）
 * @param {boolean} [withPort] - Also read the port's listeners / ポートの持ち主も読む
 * @param {number} [port] - Port, 3001 by default / ポート
 * @returns {string} Script / スクリプト
 */
function windowsTableScript(pids, withPort, port = 3001) {
  const filter = pids && pids.length ? pids.map((p) => `ProcessId=${Number(p)}`).join(' OR ') : '';
  const query = filter
    ? `Get-CimInstance Win32_Process -Filter "${filter}"`
    : 'Get-CimInstance Win32_Process';
  const portRead = withPort
    ? `try { $port = @(${portOwnersQuery(Number(port), '')}); $portKnown = $true } catch {}`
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
${portRead}
@{rows=$rows; portOwners=$port; portOwnersKnown=$portKnown} | ConvertTo-Json -Depth 3 -Compress
`;
}

const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0;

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

const lsofArgs = ['-nP', '-t', '-iTCP:3001', '-sTCP:LISTEN'];

/**
 * Parse `lsof -t` output for the port's listeners.
 *
 * @param {number} code - Exit code / 終了コード
 * @param {string} stdout - Output / 出力
 * @param {string} stderr - Errors / エラー出力
 * @returns {{portOwners: number[], portOwnersKnown: boolean}} Listeners / 持ち主
 */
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

/**
 * ps arguments for all processes or the given PIDs.
 *
 * @param {number[]} [pids] - PIDs / 対象 PID
 * @returns {string[]} Arguments / 引数
 */
function posixArgs(pids) {
  const fields = ['-o', 'pid=,ppid=,lstart=,ucomm=,args='];
  return pids && pids.length ? ['-p', pids.join(','), ...fields] : ['-A', ...fields];
}

module.exports = {
  TICKS_AT_UNIX_EPOCH,
  msToTicks,
  ticksToMs,
  portOwnersQuery,
  windowsPortOwners,
  windowsTableScript,
  parseWindowsTable,
  validPid,
  lsofArgs,
  parseLsof,
  parsePosixTable,
  posixArgs,
};
