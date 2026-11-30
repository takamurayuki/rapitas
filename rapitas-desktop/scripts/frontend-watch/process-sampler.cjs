'use strict';
/**
 * process-sampler
 *
 * Reads the frontend process tree's memory and CPU time through one PowerShell
 * kept running (Windows only; elsewhere every sample is null). Starting one per
 * sample costs an AMSI scan and a console set-up each time.
 */
const childProcess = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 30_000;

// One request line in, one JSON line (or ERR) out. The loop ends when stdin
// closes, so the child does not outlive a killed dev.js. No double quotes:
// the text is passed as a command-line argument.
const SERVER_SCRIPT = [
  'while ($null -ne [Console]::In.ReadLine()) {',
  'try {',
  '$rows = @(Get-CimInstance Win32_Process -ErrorAction Stop |',
  'Select-Object ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime);',
  '[Console]::Out.WriteLine((ConvertTo-Json -InputObject $rows -Compress))',
  "} catch { [Console]::Out.WriteLine('ERR') };",
  '[Console]::Out.Flush()',
  '}',
].join(' ');

/**
 * Sum a process and its descendants.
 *
 * @param {Array<object>} rows - Win32_Process rows / プロセス一覧
 * @param {number} rootPid - Root of the tree / ツリーの根
 * @returns {{pids: number[], rssMb: number, cpuSeconds: number} | null}
 *   Null when the root is not listed / 根が無ければ null
 */
function summarizeTree(rows, rootPid) {
  const byPid = new Map();
  const childrenByParent = new Map();
  for (const r of rows) {
    const pid = Number(r.ProcessId);
    if (!Number.isInteger(pid)) continue;
    const ppid = Number(r.ParentProcessId);
    byPid.set(pid, r);
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
  }

  const pids = [];
  const seen = new Set();
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.shift();
    if (seen.has(pid) || !byPid.has(pid)) continue;
    seen.add(pid);
    pids.push(pid);
    for (const child of childrenByParent.get(pid) || []) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  if (!pids.length) return null;

  let bytes = 0;
  let hundredNs = 0;
  for (const pid of pids) {
    const r = byPid.get(pid);
    bytes += Number(r.WorkingSetSize) || 0;
    // KernelModeTime/UserModeTime are in 100 ns units.
    hundredNs += (Number(r.KernelModeTime) || 0) + (Number(r.UserModeTime) || 0);
  }
  return { pids, rssMb: Math.round(bytes / (1024 * 1024)), cpuSeconds: hundredNs / 1e7 };
}

/**
 * Create the sampler. Nothing starts until the first sample.
 *
 * @param {object} [deps] - Settings and test seams / 設定とテスト用の差し替え
 * @param {typeof childProcess.spawn} [deps.spawn] - Process launcher / 起動関数
 * @param {number} [deps.timeoutMs] - Limit per request / 1回の時間切れ
 * @param {{warn: (message: string) => void}} [deps.log] - Failure log / 失敗のログ
 * @returns {{sample: (rootPid: number) => Promise<ReturnType<typeof summarizeTree>>, stop: () => void}}
 *   `sample` never rejects; null means no reading. `stop` is synchronous so
 *   dev.js can call it from its exit handler / 取得と停止
 */
function createProcessSampler(deps = {}) {
  const { spawn = childProcess.spawn, timeoutMs = DEFAULT_TIMEOUT_MS, log = console } = deps;
  let child = null;
  let pending = null;
  let stopped = false;
  let failing = false;

  const settle = (rows) => {
    if (!pending) return;
    const { resolve, timer, rootPid } = pending;
    pending = null;
    clearTimeout(timer);
    resolve(rows ? summarizeTree(rows, rootPid) : null);
  };

  const discard = () => {
    const old = child;
    child = null;
    if (!old) return;
    try {
      old.stdin.end();
      old.kill();
    } catch {
      /* already gone */
    }
  };

  // The child is replaced after any failure, so a reply that arrives late can
  // never be taken for the answer to a later request.
  const fail = (why) => {
    discard();
    if (!failing) log.warn(`Frontend process sampling failed (${why}); retrying next time.`);
    failing = true;
    settle(null);
  };

  const onLine = (line) => {
    try {
      const parsed = JSON.parse(line);
      failing = false;
      settle(Array.isArray(parsed) ? parsed : [parsed]);
    } catch {
      fail(line === 'ERR' ? 'the process query failed' : 'unreadable reply');
    }
  };

  const start = () => {
    const proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', SERVER_SCRIPT],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    );
    child = proc;
    let buffer = '';
    const current = (fn) => (arg) => {
      if (child === proc) fn(arg);
    };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on(
      'data',
      current((chunk) => {
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        onLine(line);
      }),
    );
    proc.on(
      'error',
      current((err) => fail(err.message)),
    );
    proc.on(
      'exit',
      current(() => fail('PowerShell exited')),
    );
    proc.stdin.on(
      'error',
      current((err) => fail(err.message)),
    );
  };

  return {
    sample(rootPid) {
      if (stopped || pending) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => fail('no reply in time'), timeoutMs);
        pending = { resolve, timer, rootPid };
        try {
          if (!child) start();
          child.stdin.write('sample\n');
        } catch (err) {
          fail(err.message);
        }
      });
    },
    stop() {
      stopped = true;
      discard();
      settle(null);
    },
  };
}

module.exports = { createProcessSampler, summarizeTree };
