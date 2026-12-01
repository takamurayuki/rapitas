/**
 * process-table
 *
 * Executes handle-verified kills, and re-exports the process-table readers and
 * parsers (table/*.cjs) under their old names. Not responsible for deciding
 * WHAT may be killed — see verified-kill.cjs (`decideKillTargets`).
 *
 * `birth` is the process creation time as UTC .NET ticks truncated to a
 * multiple of 10 (see table/parse.cjs).
 */
'use strict';

// NOTE: Reading and parsing moved to table/*.cjs (task 1682, 300-line limit);
// this file keeps the kill scripts so the kill-path allow-list stays one file.
const { childProcess, bindChildProcess } = require('./table/child-process.cjs');
const {
  TICKS_AT_UNIX_EPOCH,
  msToTicks,
  ticksToMs,
  windowsPortOwners,
  parseWindowsTable,
  parsePosixTable,
} = require('./table/parse.cjs');
const { readTableSync, readTable } = require('./table/read.cjs');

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
