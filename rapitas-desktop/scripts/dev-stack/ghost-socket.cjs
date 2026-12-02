'use strict';
/**
 * ghost-socket
 *
 * Ghost sockets: frees inherited LISTEN handles and records diagnostics.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { GHOST_HOLDER_NAMES } = require('../ghost-socket-recovery.cjs');
const devOwner = require('../dev-owner.cjs');

/**
 * @param {{log: object, logFile: string, killOrphanWorktreeTrees: Function, owner?: object}} deps -
 *   Logger, diagnostics file and the tree sweep / ロガー・診断ファイル・木の掃除
 * @returns {object} Sweep and diagnostics; build once per run / 1回の起動で1つだけ作る
 */
function createGhostSocket(deps) {
  const { log, logFile: GHOST_SOCKET_LOG_FILE, killOrphanWorktreeTrees } = deps;
  const { killRow } = deps.owner || devOwner;

  // Ports a ghost-socket diagnostic snapshot has already been captured for in
  // THIS dev.js run — avoids writing a near-duplicate entry every time a retry
  // loop re-detects the same still-unresolved ghost.
  const ghostSocketCapturedPorts = new Set();

  /**
   * Kill orphaned handle-holders that keep a DEAD backend's sockets alive.
   *
   * 実証済みの因果 (2026-08-29..09-05, 5+ 事例): dev-restart で旧バックエンドが
   * 死んでも、その存命中に spawn された子（検証ゲートの tsc/vitest、runtime-smoke
   * のブラウザ、bash 由来の tail/find など）が継承した listen ソケットのハンドルを
   * 持ったまま孤児化すると、カーネルは LISTEN を死んだ PID 名義で生かし続け、
   * 新バックエンドへの接続が奪われて全 UI が永久ロードになる。保持者を kill
   * すれば即座に解消する（OS再起動は不要）— このヘルパーはその手動手順の自動化。
   *
   * 安全弁: 「親PIDが消滅」かつ「名前が既知の使い捨てヘルパー」だけを対象にし、
   * 対話型 claude・バックエンド系 bun (dev:stable / index.ts / agent-worker) は
   * コマンドラインで除外する。
   *
   * @param {number} port - The port whose ghost LISTEN triggered this sweep.
   */
  function killGhostHandleHolders(port) {
    // A worktree dev stack can hold the handle with a live parent of its own,
    // which the name-and-orphan rule below never matches (task 514, 2026-11-20).
    const trees = killOrphanWorktreeTrees();
    if (trees > 0) console.log(`  🧹 Killed ${trees} orphaned worktree tree(s) for port ${port}`);
    const script = `
$live = @{}
Get-CimInstance Win32_Process | ForEach-Object { $live[$_.ProcessId] = $_ }
$killed = @()
foreach ($p in $live.Values) {
  if ($p.SessionId -eq 0) { continue }
  if ($live.ContainsKey($p.ParentProcessId)) { continue }
  if ($p.Name -notmatch '${GHOST_HOLDER_NAMES.source}') { continue }
  $cl = "$($p.CommandLine)"
  if ($p.Name -eq 'claude.exe' -and $cl -notmatch '--print') { continue }
  if ($p.Name -eq 'bun.exe' -and ($cl -match 'dev:stable|index\.ts|agent-worker')) { continue }
  if ($p.Name -match 'msedge' -and $cl -notmatch 'rapitas|--headless|smoke') { continue }
  $b = ''; if ($p.CreationDate) { $t = $p.CreationDate.ToUniversalTime().Ticks; $t -= $t % 10; $b = [string]$t }
  $killed += "$($p.Name):$($p.ProcessId):$b"
}
$killed -join ','
`.trim();
    try {
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 20000 },
      );
      const killed = [];
      for (const item of (out || '').trim().split(',').filter(Boolean)) {
        const [Name, pid, Birth] = item.split(':');
        try {
          killRow({ ProcessId: Number(pid), Name, Birth }, { source: 'dev:ghost-holder' });
          killed.push(`${Name}:${pid}`);
        } catch {}
      }
      if (killed.length) {
        console.log(`  🧹 Killed ghost handle holder(s) for port ${port}: ${killed.join(',')}`);
      } else {
        console.log(`  🧹 Ghost sweep for port ${port}: no orphan holders matched.`);
      }
    } catch (err) {
      console.warn(`  Ghost handle-holder sweep failed: ${err && err.message ? err.message : err}`);
    }
  }

  /**
   * Best-effort, read-only diagnostic snapshot for a confirmed "ghost socket"
   * (a LISTEN entry whose owning PID no longer exists — `hasListenEntry()`
   * true but `getListeningPids()` empty). No app-level fix can make this go
   * away (the owning process is already gone; there's nothing left to kill),
   * and it has previously only cleared via a full OS restart. Rather than
   * lose the chance to investigate WHY once the incident is over, this
   * captures everything that's plausibly relevant — OS uptime (does it
   * correlate with how long the machine has been up without a reboot?),
   * whether Docker Desktop/WSL2/Hyper-V networking is active (their virtual
   * switches/NAT layers are a common source of exactly this kind of socket
   * confusion), antivirus presence, and the raw netstat/Get-NetTCPConnection
   * state — to a log file that survives the process dying, so a later
   * investigation isn't limited to whatever happened to still be on screen.
   *
   * @param {number} port
   * @param {number} deadPid - The PID netstat/Get-NetTCPConnection still reports as the (no-longer-existing) owner.
   */
  function captureGhostSocketDiagnostics(port, deadPid) {
    if (ghostSocketCapturedPorts.has(port)) return;
    ghostSocketCapturedPorts.add(port);

    // One PowerShell script gathering every signal in a single process spawn
    // (each of these individually is cheap, but this only runs on a rare,
    // already-broken-startup path, so a few extra hundred ms here is a
    // reasonable trade for not needing a second round-trip). Every step is
    // individually try/catch'd so one missing module (e.g. Hyper-V not
    // installed) doesn't blank out the rest of the snapshot.
    const script = `
$result = [ordered]@{}
try { $result.netTcpConnections = Get-NetTCPConnection -LocalPort ${port} -ErrorAction Stop | Select-Object LocalPort,State,OwningProcess,CreationTime } catch { $result.netTcpConnectionsError = "$_" }
try { $result.rawNetstat = (netstat -ano | Select-String ":${port} ") -join "\`n" } catch { $result.rawNetstatError = "$_" }
try { $os = Get-CimInstance Win32_OperatingSystem; $result.lastBootUpTime = $os.LastBootUpTime; $result.uptimeHours = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1) } catch { $result.osInfoError = "$_" }
try { $result.dockerProcesses = Get-Process -Name 'Docker Desktop','com.docker.backend','com.docker.service','vpnkit' -ErrorAction SilentlyContinue | Select-Object Name,Id } catch { $result.dockerProcessesError = "$_" }
try { $result.wslVmProcesses = Get-Process -Name 'vmmem','vmmemWSL' -ErrorAction SilentlyContinue | Select-Object Name,Id } catch { $result.wslVmProcessesError = "$_" }
try { $result.hyperVSwitches = Get-VMSwitch -ErrorAction Stop | Select-Object Name,SwitchType } catch { $result.hyperVSwitchesError = "$_" }
try { $result.antivirus = Get-CimInstance -Namespace 'root/SecurityCenter2' -ClassName AntivirusProduct -ErrorAction Stop | Select-Object displayName } catch { $result.antivirusError = "$_" }
try { $result.totalTcpConnections = (Get-NetTCPConnection -ErrorAction Stop | Measure-Object).Count } catch { $result.totalTcpConnectionsError = "$_" }
$result | ConvertTo-Json -Compress -Depth 4
`.trim();

    let snapshot = null;
    try {
      const encoded = Buffer.from(script, 'utf16le').toString('base64');
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 15000 },
      );
      snapshot = JSON.parse((out || '{}').trim() || '{}');
    } catch (err) {
      snapshot = { captureError: err && err.message ? err.message : String(err) };
    }

    const entry = {
      timestamp: new Date().toISOString(),
      port,
      deadPid,
      ...snapshot,
    };

    try {
      fs.mkdirSync(path.dirname(GHOST_SOCKET_LOG_FILE), { recursive: true });
      fs.appendFileSync(GHOST_SOCKET_LOG_FILE, `${JSON.stringify(entry)}\n`);
      log.warn(
        `Ghost socket on port ${port} (dead PID ${deadPid}) — diagnostic snapshot appended to ${GHOST_SOCKET_LOG_FILE}`,
      );
    } catch (err) {
      log.warn(
        `Ghost socket diagnostics captured but could not be written to disk: ${err.message}`,
      );
    }
  }

  return { killGhostHandleHolders, captureGhostSocketDiagnostics };
}

module.exports = { createGhostSocket };
