/**
 * dev-owner
 *
 * dev.js's side of task 1575: every force-kill dev.js issues goes through the
 * shared identity-verified kill (scripts/process-kill/verified-kill.cjs), and
 * the servers dev.js starts receive its identity (RAPITAS_DEV_OWNER) so they
 * can stop themselves when dev.js is gone. Not responsible for choosing what
 * to clean up; dev.js keeps those rules.
 */
'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const vk = require('../../scripts/process-kill/verified-kill.cjs');

/** Exit handlers have ~5 s after a console window closes; kills get 4 s of it. */
const CLEANUP_KILL_BUDGET_MS = 4_000;

let budget = null;

/**
 * Run `fn` with a total time budget for the verified kills it issues. Once
 * spent, further kills are refused with `budget-exceeded`.
 *
 * @param {number} ms - Budget / 予算
 * @param {() => void} fn - Work / 処理
 * @param {() => number} [now] - Clock / 時計
 * @returns {{exceeded: boolean, spentMs: number}} Outcome / 結果
 */
function withKillBudget(ms, fn, now = Date.now) {
  // NOTE: One absolute deadline from the start (task 1575, R5). Counting only
  // the time spent inside each kill let the work between kills (port scans,
  // CIM queries) run the cleanup past 4 s with PID kills still going out.
  const start = now();
  budget = { deadlineMs: start + ms, exceeded: false, now };
  try {
    fn();
    return { exceeded: budget.exceeded, spentMs: Math.min(ms, now() - start) };
  } finally {
    budget = null;
  }
}

function runKill(request, deps) {
  if (!budget) return vk.verifiedKillSync(request, deps);
  const clock = (deps && deps.now) || budget.now;
  const report = vk.verifiedKillSync(
    { ...request, deadlineMs: budget.deadlineMs },
    { now: clock, ...deps },
  );
  if (report.targets.some((t) => t.why === 'budget-exceeded')) budget.exceeded = true;
  return report;
}

/** dev.js's DESKTOP_DATA_DIR, the same data dir it hands the backend (RAPITAS_DATA_DIR). */
function dataDir() {
  return path.resolve(__dirname, '..', '.data');
}

function throwUnlessKilled(pid, report) {
  const t = report.targets.find((x) => x.pid === pid);
  if (t && t.result === 'killed') return report;
  // dev.js call sites treat "not found" as already terminated.
  if (!t || t.result === 'gone') throw new Error(`PID ${pid} not found`);
  throw new Error(`PID ${pid} refused: ${t.why}`);
}

/**
 * Force-kill one PID that dev.js selected just now. The process must have been
 * born before `selectedAt`, so a PID reused after the selection is refused.
 * Throws like `execSync('taskkill …')` did, so existing catch blocks still work.
 *
 * @param {number} pid - Target / 対象
 * @param {{source: string, reason?: string, tree?: boolean, exe?: string, selectedAt?: number, deps?: object}} opts - Context / 文脈
 * @returns {object} Report / 結果
 * @throws {Error} `PID n not found` when gone, `refused` when not verified / 停止できなかったとき
 */
function forceKillPid(pid, opts) {
  // NOTE: netstat/ps gave a bare PID. Its identity is read now and must have
  // been born before the selection; a PID reused after it is refused. The
  // kill then re-checks birth and exe through the process handle.
  const selectedAt = opts.selectedAt ?? Date.now();
  if (budget && budget.now() >= budget.deadlineMs) {
    budget.exceeded = true;
    throw new Error(`PID ${pid} refused: budget-exceeded`);
  }
  const fromDeps =
    opts.deps && opts.deps.readTableSync
      ? (p) => opts.deps.readTableSync({ pids: [p] }).rows.find((r) => r.pid === p) || null
      : null;
  let row = null;
  try {
    row = (opts.readIdentity || fromDeps || vk.readIdentitySync)(pid);
  } catch {}
  if (!row) throw new Error(`PID ${pid} not found`);
  const bornMs = vk.ticksToMs(row.birth);
  if (!(bornMs <= selectedAt)) throw new Error(`PID ${pid} refused: born-after-selection`);
  if (opts.exe && vk.normExe(opts.exe) !== vk.normExe(row.exe))
    throw new Error(`PID ${pid} refused: exe-mismatch`);
  const report = runKill(
    {
      targets: [{ pid, birth: row.birth, exe: row.exe }],
      tree: !!opts.tree,
      source: opts.source,
      reason: opts.reason,
      backendPolicy: opts.backendPolicy,
      dataDir: dataDir(),
      role: 'dev.js',
      timeoutMs: 10_000,
    },
    opts.deps,
  );
  return throwUnlessKilled(pid, report);
}

/**
 * Force-kill a Win32_Process row returned by {@link queryWin32Processes},
 * using the row's own creation time and name as the identity.
 *
 * @param {{ProcessId: number, Name?: string, Birth?: string}} row - CIM row / CIM の行
 * @param {{source: string, reason?: string, tree?: boolean, deps?: object}} opts - Context / 文脈
 * @returns {object} Report / 結果
 * @throws {Error} When not killed / 停止できなかったとき
 */
function killRow(row, opts) {
  const pid = Number(row.ProcessId);
  if (!row.Birth) return forceKillPid(pid, { ...opts, exe: row.Name });
  const report = runKill(
    {
      targets: [{ pid, birth: String(row.Birth), exe: row.Name }],
      tree: !!opts.tree,
      source: opts.source,
      reason: opts.reason,
      backendPolicy: opts.backendPolicy,
      dataDir: dataDir(),
      role: 'dev.js',
      timeoutMs: 10_000,
    },
    opts.deps,
  );
  return throwUnlessKilled(pid, report);
}

/**
 * Win32_Process rows with `Birth` (UTC ticks, the verified-kill unit).
 *
 * @param {string} filter - WQL filter / WQL フィルタ
 * @returns {Array<object>} Rows, [] on failure / 行
 */
function queryWin32Processes(filter) {
  const script = `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { $b=''; if ($_.CreationDate) { $t=$_.CreationDate.ToUniversalTime().Ticks; $t -= $t % 10; $b=[string]$t }; [pscustomobject]@{ProcessId=$_.ProcessId; ParentProcessId=$_.ParentProcessId; Name=$_.Name; CommandLine=$_.CommandLine; ExecutablePath=$_.ExecutablePath; Birth=$b} } | ConvertTo-Json -Compress`;
  let out = '';
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  const trimmed = (out || '').trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    // ConvertTo-Json returns an object, not an array, for a single row.
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/**
 * Record a child's exact identity (birth and exe) right after spawn, so a
 * later restart can stop the old backend by it. Read while the child runs
 * (our handle keeps its PID from being reused); a child that has already
 * exited records nothing, and is then never killed by PID.
 *
 * @param {import('child_process').ChildProcess | null} child - Child / 子プロセス
 * @param {(pid: number) => object | null} [read] - Identity reader / 身元の読み取り
 * @returns {object | null} Recorded identity / 記録した身元
 */
function recordSpawnIdentitySync(child, read = vk.readIdentitySync) {
  return vk.recordSpawnIdentitySync(child, read);
}

/**
 * PID-file fields proving which process the PID was: the exact identity read
 * at spawn, or nothing (then the file is never used to kill).
 *
 * @param {number} pid - Child pid / 子の PID
 * @returns {{birth?: string, exe?: string}} Fields / 項目
 */
function identityFields(pid) {
  const id = vk.spawnIdentity(pid);
  return id ? { birth: id.birth, exe: id.exe } : {};
}

/**
 * Stop a child dev.js spawned, with its tree, after checking its PID is still
 * the child (exact identity recorded at spawn). Without a verified identity it
 * never kills by PID: only a live child is stopped through its own handle,
 * which never refers to a reused PID.
 *
 * NOTE: Replaces `taskkill /F /T /PID` plus a `ParentProcessId=` child sweep;
 * that sweep did not check birth order, so a reused parent PID could take an
 * unrelated process (task 1575).
 *
 * @param {import('child_process').ChildProcess | null} child - Child / 子プロセス
 * @param {{source: string, reason?: string, backendPolicy?: string, deps?: object}} opts - Context / 文脈
 * @returns {boolean} True when killed by identity / 身元を確かめて止めたら true
 */
function killProcessTree(child, opts) {
  if (!child || child.killed || !child.pid) return false;
  const identity = vk.spawnIdentity(child);
  let killed = false;
  if (identity) {
    const report = runKill(
      {
        targets: [{ ...identity, spec: 'root' }],
        tree: true,
        source: opts.source,
        reason: opts.reason || 'stop a server dev.js started',
        backendPolicy: opts.backendPolicy,
        dataDir: dataDir(),
        role: 'dev.js',
        timeoutMs: 10_000,
      },
      opts.deps,
    );
    killed = report.killed.includes(child.pid);
  }
  if (!killed && child.exitCode === null && child.signalCode === null) {
    ((opts.deps && opts.deps.audit) || vk.appendKillAudit)(
      {
        ts: new Date().toISOString(),
        kind: 'self',
        source: opts.source,
        reason: identity ? 'identity not verified' : 'no spawn identity',
        command: `child-handle kill pid=${child.pid} source=${opts.source}`,
        backendPolicy: 'protect',
        targets: [
          { spec: 'root', pid: child.pid, name: '', birth: '', result: 'killed-by-handle' },
          { spec: 'descendants', pid: 0, name: '', birth: '', result: 'unresolved' },
        ],
        host: { pid: process.pid, role: 'dev.js' },
      },
      { dataDir: dataDir() },
    );
    try {
      child.kill('SIGKILL');
    } catch {}
  }
  return killed;
}

/**
 * This dev.js's owner token, read once at startup. Null (and a warning) when
 * the identity cannot be read: servers then start without an owner and keep
 * their old parent watch.
 *
 * @param {(pid: number) => object | null} [read] - Identity reader / 身元の読み取り
 * @returns {string | null} Token / トークン
 */
function resolveOwnerToken(read = vk.readIdentitySync) {
  try {
    const me = read(process.pid);
    if (me && me.birth && me.exe)
      return vk.formatOwnerToken({ pid: process.pid, birth: me.birth, exe: me.exe });
  } catch {}
  console.warn('  Could not read this dev.js identity; servers will not watch their owner.');
  return null;
}

/**
 * Identity for a PID file that dev.js wrote, or null for a file that proves
 * nothing.
 *
 * @param {{pid: number, birth?: string, exe?: string}} info - File / ファイルの内容
 * @returns {object | null} Identity / 身元
 */
function pidFileIdentity(info) {
  if (!info || !Number.isInteger(info.pid)) return null;
  // NOTE: Only an exact birth plus exe proves the PID (task 1575, Q1); files
  // with just a spawn time (startedAt / spawnedAtMs) are legacy and never killed.
  if (typeof info.birth === 'string' && /^\d+$/.test(info.birth) && info.exe)
    return { pid: info.pid, birth: info.birth, exe: info.exe };
  return null;
}

/**
 * Kill the process a PID file recorded, only while its identity still matches.
 *
 * @param {object} info - PID file content / PID ファイルの内容
 * @param {{source: string, tree?: boolean, deps?: object}} opts - Context / 文脈
 * @returns {'killed' | 'gone' | 'refused' | 'legacy'} Outcome / 結果
 */
function killPidFileProcess(info, opts) {
  const identity = pidFileIdentity(info);
  if (!identity) return 'legacy';
  const report = runKill(
    {
      targets: [{ ...identity, spec: 'pid-file' }],
      tree: opts.tree !== false,
      source: opts.source,
      reason: 'process recorded by a previous dev.js run',
      backendPolicy: opts.backendPolicy,
      dataDir: dataDir(),
      role: 'dev.js',
      timeoutMs: 10_000,
    },
    opts.deps,
  );
  const t = report.targets.find((x) => x.pid === info.pid);
  return t ? (t.result === 'pending' ? 'refused' : t.result) : 'gone';
}

module.exports = {
  CLEANUP_KILL_BUDGET_MS,
  withKillBudget,
  forceKillPid,
  killRow,
  queryWin32Processes,
  killProcessTree,
  resolveOwnerToken,
  pidFileIdentity,
  killPidFileProcess,
  recordSpawnIdentitySync,
  identityFields,
  ALLOW_OWN_BACKEND: vk.ALLOW_OWN_BACKEND,
  buildOwnedEnv: vk.buildOwnedEnv,
  OWNER_ENV: vk.OWNER_ENV,
};
