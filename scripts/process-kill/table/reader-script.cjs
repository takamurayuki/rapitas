/**
 * process-kill/table/reader-script
 *
 * The fixed PowerShell program of the persistent process-table reader. It reads
 * one JSON request per stdin line and writes one JSON answer per stdout line.
 * Not responsible for starting, timing out or replacing it
 * (persistent-reader.cjs).
 *
 * Request: {"id":N,"kind":"table"|"resource"|"cpu","pids":[int],"withPort":bool,"port":int}
 * Answer:  {"id":N,"ok":true,"body":"<the one-shot script's exact output>"}
 *          or {"id":N,"ok":false,"error":"..."}
 *
 * The body of each kind is what the one-shot read printed before, so the same
 * parser reads both: table = read.cjs (parseWindowsTable), resource =
 * snapshot-reader.ts (parseResourceTable), cpu = rapitas-process-cpu.ts
 * (parseCimOutput). No script text is ever sent over stdin.
 */
'use strict';

const { portOwnersQuery } = require('./parse.cjs');

// NOTE: The birth lines below must stay byte-identical to WINDOWS_BIRTH_EXPR
// (snapshot-reader.ts) and parse.cjs; snapshot-reader.test.ts pins all three.
// The trackers and the kill path compare births across these listings.
const READER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
# NOTE: [Console]::In is a synchronized reader in PS 5.1, so ReadLineAsync on it
# blocks and the owner check below would never run. A StreamReader over the raw
# stream reads on the thread pool, and Wait(5000) returns.
$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$out.AutoFlush = $true
$script:owner = $null
$script:session = $null

function Read-Request {
  $task = $in.ReadLineAsync()
  while (-not $task.Wait(5000)) {
    if ($script:owner -and $script:owner.HasExited) { exit 0 }
  }
  return $task.Result
}

function Get-Cs {
  if ($null -eq $script:session) {
    try { $script:session = New-CimSession -SessionOption (New-CimSessionOption -Protocol Dcom) -ErrorAction Stop } catch { $script:session = $null }
  }
  if ($script:session) { return @{ CimSession = $script:session } }
  return @{}
}

function Get-Processes($req, $cs) {
  $ids = @($req.pids | Where-Object { $null -ne $_ } | ForEach-Object { [int]$_ })
  if ($ids.Count -gt 0) {
    $filter = [string]::Join(' OR ', @($ids | ForEach-Object { 'ProcessId=' + $_ }))
    return @(Get-CimInstance Win32_Process -Filter $filter @cs)
  }
  return @(Get-CimInstance Win32_Process @cs)
}

function Read-Table($req, $cs) {
  $rows = @(Get-Processes $req $cs | ForEach-Object {
    $b = ''
    if ($_.CreationDate) { $t = $_.CreationDate.ToUniversalTime().Ticks; $t -= $t % 10; $b = [string]$t }
    [pscustomobject]@{pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; birth=$b; exe=[string]$_.Name; cmd=[string]$_.CommandLine}
  })
  $port = @()
  $portKnown = $false
  if ($req.withPort -eq $true) {
    $portNum = [int]$req.port
    try { $port = @(${portOwnersQuery('$portNum', '@cs')}); $portKnown = $true } catch {}
  }
  return (@{rows=$rows; portOwners=$port; portOwnersKnown=$portKnown} | ConvertTo-Json -Depth 3 -Compress)
}

function Read-Resource($req, $cs) {
  $rows = @(Get-CimInstance Win32_Process @cs | ForEach-Object {
    $b = ''
    if ($_.CreationDate) { $t = $_.CreationDate.ToUniversalTime().Ticks; $t -= $t % 10; $b = [string]$t }
    [pscustomobject]@{pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; birth=$b; exe=[string]$_.Name; cmd=[string]$_.CommandLine; k=$_.KernelModeTime; u=$_.UserModeTime; ws=$_.WorkingSetSize}
  })
  return (@{rows=$rows} | ConvertTo-Json -Depth 3 -Compress)
}

function Read-Cpu($req, $cs) {
  $lines = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,UserModeTime,KernelModeTime @cs | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.UserModeTime + $_.KernelModeTime)" })
  return [string]::Join([string][char]10, $lines)
}

try {
  $first = Read-Request
  if ($null -eq $first) { exit 0 }
  $script:owner = [System.Diagnostics.Process]::GetProcessById([int](ConvertFrom-Json $first).owner)
  $null = $script:owner.Handle
} catch { exit 0 }

while ($true) {
  try { $line = Read-Request } catch { exit 0 }
  if ($null -eq $line) { exit 0 }
  if (-not $line.Trim()) { continue }
  $id = 0
  try {
    $req = ConvertFrom-Json $line
    $id = [int]$req.id
    $kind = [string]$req.kind
    $cs = Get-Cs
    if ($kind -eq 'table') { $body = Read-Table $req $cs }
    elseif ($kind -eq 'resource') { $body = Read-Resource $req $cs }
    elseif ($kind -eq 'cpu') { $body = Read-Cpu $req $cs }
    else { throw ('unknown kind: ' + $kind) }
    $res = @{ id = $id; ok = $true; body = [string]$body }
  } catch {
    $script:session = $null
    $res = @{ id = $id; ok = $false; error = [string]$_.Exception.Message }
  }
  $out.WriteLine(($res | ConvertTo-Json -Compress))
}
`;

/** Arguments for powershell.exe; the script travels as -EncodedCommand (UTF-16LE). */
const READER_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-NoLogo',
  '-ExecutionPolicy',
  'Bypass',
  '-EncodedCommand',
  Buffer.from(READER_SCRIPT, 'utf16le').toString('base64'),
];

const KINDS = new Set(['table', 'resource', 'cpu']);

/**
 * Reduce a read request to the allow-listed keys of the Request line above.
 * Moved here from persistent-reader.cjs, which had reached the 300-line limit.
 *
 * @param {{kind?: string, pids?: unknown[], withPort?: boolean, port?: number}} request - Caller's request / 呼び出し元の要求
 * @returns {{kind: string, pids: number[], withPort: boolean, port: number} | null} Request, or null when invalid / 正規化した要求（不正なら null）
 */
function normalizeRequest(request) {
  if (!request || !KINDS.has(request.kind)) return null;
  const pids = (request.pids || []).map(Number);
  if (!pids.every((p) => Number.isSafeInteger(p) && p > 0)) return null;
  const port = Number.isSafeInteger(request.port) ? request.port : 3001;
  return { kind: request.kind, pids, withPort: Boolean(request.withPort), port };
}

module.exports = { READER_SCRIPT, READER_ARGS, normalizeRequest };
