/**
 * dev-stop
 *
 * The stop sequence of `dev.js --stop` (and of the tray Quit in a debug build,
 * #1640): stop the running dev.js, ask the backend to shut down, stop the
 * backend and frontend trees from their PID files, sweep strays, free the
 * ports and confirm they are free. Every side effect is injected, so the order
 * is tested without touching a real process. Not responsible for deciding
 * which process is rapitas-owned or how a kill is verified; dev.js and
 * dev-owner.cjs keep those.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const vk = require('../../scripts/process-kill/verified-kill.cjs');

/** Longest wait for the backend port to close after an accepted shutdown request. */
const GRACEFUL_WAIT_MS = 8_000;
const GRACEFUL_POLL_MS = 250;
/**
 * Kill budget of an explicit stop. The 4 s exit-handler budget exists because
 * a closing console window gives ~5 s; `--stop` has no such limit, and 4 s ran
 * out on CIM queries and the wait before the port kills were even tried.
 */
const STOP_KILL_BUDGET_MS = 30_000;
const PORT_RELEASE_ATTEMPTS = 5;
const PORT_RETRY_SLEEP_MS = 500;
/** dev.js's own identity, written next to backend.pid / frontend.pid. */
const OWNER_FILE = 'dev.pid';

/**
 * POST to the local backend and return its HTTP status, synchronously.
 * Runs a child node because the caller (an exit handler) cannot await.
 *
 * @param {number} port - Backend port / バックエンドのポート
 * @param {string} route - Path / パス
 * @param {number} timeoutMs - Request timeout / タイムアウト
 * @returns {number | null} Status, or null when nothing answered / 状態コード。応答なしは null
 */
function httpPostStatusSync(port, route, timeoutMs) {
  const script = `const r=require('http').request({hostname:'127.0.0.1',port:${Number(port)},path:${JSON.stringify(route)},method:'POST',headers:{'Content-Type':'application/json'},timeout:${Number(timeoutMs)}},(s)=>{process.stdout.write(String(s.statusCode));s.resume();s.on('end',()=>process.exit(0))});r.on('error',()=>process.exit(1));r.on('timeout',()=>{r.destroy();process.exit(1)});r.end()`;
  const out = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    timeout: timeoutMs + 2_000,
    windowsHide: true,
  });
  const status = Number.parseInt(String(out.stdout || '').trim(), 10);
  return Number.isInteger(status) && status > 0 ? status : null;
}

/**
 * Ask the backend to shut down. Only a 2xx counts: a 401 (no admin token
 * outside NODE_ENV=development) used to be read as success by `curl -s`.
 *
 * @param {number} port - Backend port / バックエンドのポート
 * @param {{httpPostStatus: Function}} deps - HTTP client / HTTP の依存
 * @returns {'accepted' | 'rejected' | 'unreachable'} Outcome / 結果
 */
function requestShutdown(port, deps) {
  let status = null;
  try {
    status = deps.httpPostStatus(port, '/agents/shutdown', 3_000);
  } catch {
    return 'unreachable';
  }
  if (status === null || status === undefined) return 'unreachable';
  return status >= 200 && status < 300 ? 'accepted' : 'rejected';
}

/**
 * Free the given ports: kill only owners `isRapitasOwned` accepts, retry a
 * few times, then report which ports are still listening.
 *
 * @param {number[]} ports - Ports / ポート
 * @param {{isListening: Function, listeningPids?: Function, isRapitasOwned?: Function, killPid?: Function, recoverGhost?: Function, prepare?: Function, sleep?: Function, now: Function, deadline?: number, log?: Function}} deps - Dependencies / 依存
 * @returns {{free: number[], busy: number[]}} Final state / 最終状態
 */
function releasePorts(ports, deps) {
  const deadline = deps.deadline ?? Infinity;
  const log = deps.log || (() => {});
  const foreign = new Set();
  for (const port of ports) if (deps.prepare) deps.prepare(port);
  for (let attempt = 0; attempt < PORT_RELEASE_ATTEMPTS; attempt++) {
    const pending = ports.filter((p) => !foreign.has(p) && deps.isListening(p));
    if (pending.length === 0) break;
    if (deps.now() >= deadline) {
      log('  Stop budget spent — not killing port owners any more.');
      break;
    }
    let acted = false;
    for (const port of pending) {
      const pids = [...deps.listeningPids(port)];
      if (pids.length === 0) {
        // A LISTEN entry without a live owner: the ghost-socket sweep's job.
        if (deps.recoverGhost) deps.recoverGhost(port);
        acted = true;
        continue;
      }
      for (const pid of pids) {
        if (!deps.isRapitasOwned(pid)) {
          foreign.add(port);
          log(`  PID ${pid} on port ${port} does not look rapitas-related — not killed.`);
          continue;
        }
        if (deps.now() >= deadline) break;
        acted = true;
        try {
          deps.killPid(pid, port);
          log(`  Killed PID ${pid} on port ${port}.`);
        } catch {}
      }
    }
    // Wait after the kills, so even the last attempt's socket can close
    // before the final check below.
    if (acted) deps.sleep(PORT_RETRY_SLEEP_MS);
  }
  const busy = ports.filter((p) => deps.isListening(p));
  return { free: ports.filter((p) => !busy.includes(p)), busy };
}

/** Results after which the PID file proves nothing more and is removed. */
const SETTLED = new Set(['killed', 'gone', 'legacy']);

/** 段ごとの例外を記録し、後続の停止とポート確認を続ける。 */
function attempt(record, step, fn, failed = true) {
  try {
    fn();
    return true;
  } catch (err) {
    record(step, `error ${(err && err.message) || err}`, { failed });
    return false;
  }
}

function stopPidFile(name, step, deps, record, past) {
  // ランチャーだけを先に止め、サーバーには正常停止の機会を残す。
  const tree = name !== OWNER_FILE;
  attempt(record, step, () => {
    const info = deps.readPidFile(name);
    if (!info || (!tree && !Number.isInteger(info.pid))) return record(step, 'absent');
    if (!tree && info.pid === deps.selfPid) return record(step, 'self');
    if (tree && past()) return record(step, 'budget-exceeded', { failed: true });
    const { result, failed, targets } = deps.killPidFile(info, { name, tree });
    record(step, result, { failed, targets });
    if (failed || !SETTLED.has(result)) return;
    attempt(
      record,
      `remove ${name}`,
      () => {
        const current = deps.readPidFile(name);
        if (
          current &&
          ['pid', 'birth', 'exe', 'startedAt'].every((key) => info[key] === current[key])
        ) {
          deps.removePidFile(name);
        }
      },
      false,
    );
  });
}

function waitForPortClose(port, until, deps) {
  while (deps.isListening(port)) {
    if (deps.now() >= until) return 'timeout';
    deps.sleep(GRACEFUL_POLL_MS);
  }
  return 'closed';
}

function stopSequence(opts, deps, deadline, record) {
  const backendPort = opts.ports[0];
  const past = () => deps.now() >= deadline;
  stopPidFile(OWNER_FILE, 'stop-dev-js', deps, record, past);
  const asked = deps.isListening(backendPort) ? requestShutdown(backendPort, deps) : 'not-running';
  record('request-shutdown', asked);
  const until = Math.min(deps.now() + GRACEFUL_WAIT_MS, deadline);
  record(
    'wait-port',
    asked === 'accepted' ? waitForPortClose(backendPort, until, deps) : 'skipped',
  );
  // バックエンドが正常停止した場合も、画面側を含む両ツリーを確認する。
  for (const name of ['frontend.pid', 'backend.pid']) {
    stopPidFile(name, `stop ${name}`, deps, record, past);
  }
  // After the shutdown request, so agent-worker can save its state first.
  if (past()) record('sweep-strays', 'budget-exceeded', { failed: true });
  else if (attempt(record, 'sweep-strays', deps.sweepStrays)) record('sweep-strays', 'done');
  const { busy } = releasePorts(opts.ports, { ...deps, deadline });
  record('release-ports', busy.length ? `busy ${busy.join(',')}` : 'free');
  return busy;
}

/**
 * Stop the whole dev stack and confirm its ports are free.
 *
 * @param {{ports: number[], requiredPorts?: number[], budgetMs?: number}} opts - Backend port first / 先頭はバックエンドのポート
 * @param {object} deps - Injected side effects (see dev-stop.test.cjs) / 副作用の依存
 * @returns {{ok: boolean, busyPorts: number[], failedSteps: string[], budgetExceeded: boolean, steps: Array<{step: string, result: string, failed: boolean, targets?: object[]}>}} 停止結果
 */
function stopDevStack(opts, deps) {
  const steps = [];
  const log = deps.log || (() => {});
  const record = (step, result, { failed = false, targets } = {}) => {
    steps.push({ step, result, failed, ...(targets && { targets }) });
    log(`  ${step}: ${result}`);
    for (const { pid, result, why, disposition } of targets || []) {
      if (disposition !== 'settled') log(`    pid=${pid} ${result} why=${why} (${disposition})`);
    }
  };
  const budgetMs = opts.budgetMs ?? STOP_KILL_BUDGET_MS;
  const deadline = deps.now() + budgetMs;
  const withBudget = deps.withKillBudget || ((ms, fn) => (fn(), { exceeded: false }));
  let busyPorts = opts.ports.slice();
  const { exceeded } = withBudget(budgetMs, () => {
    busyPorts = stopSequence(opts, deps, deadline, record);
  });
  const required = opts.requiredPorts || opts.ports;
  const budgetExceeded = exceeded || deps.now() >= deadline;
  const failedSteps = steps.filter((s) => s.failed).map((s) => s.step);
  return {
    ok: !required.some((p) => busyPorts.includes(p)) && failedSteps.length === 0 && !budgetExceeded,
    busyPorts,
    failedSteps,
    budgetExceeded,
    steps,
  };
}

/**
 * Record this dev.js's identity so a later `--stop` can stop it by identity.
 *
 * @param {string} dataDir - Data dir / データディレクトリ
 * @param {(pid: number) => {birth?: string, exe?: string} | null} [read] - Identity reader / 身元の読み取り
 * @param {number} [pid] - This process / 自プロセス
 * @returns {boolean} True when written / 書いたら true
 */
function writeOwnerFile(dataDir, read = vk.readIdentitySync, pid = process.pid) {
  let id = null;
  try {
    id = read(pid);
  } catch {}
  // A file without birth and exe would never be used to kill; write none.
  if (!id || !id.birth || !id.exe) return false;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const body = { pid, startedAt: new Date().toISOString(), birth: id.birth, exe: id.exe };
    fs.writeFileSync(path.join(dataDir, OWNER_FILE), JSON.stringify(body));
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the owner file, only when it still names this process (a newer
 * dev.js may have replaced it).
 *
 * @param {string} dataDir - Data dir / データディレクトリ
 * @param {number} [pid] - This process / 自プロセス
 * @returns {boolean} True when removed / 消したら true
 */
function removeOwnerFileIfMine(dataDir, pid = process.pid) {
  const file = path.join(dataDir, OWNER_FILE);
  try {
    if (JSON.parse(fs.readFileSync(file, 'utf8')).pid !== pid) return false;
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  GRACEFUL_WAIT_MS,
  STOP_KILL_BUDGET_MS,
  OWNER_FILE,
  httpPostStatusSync,
  requestShutdown,
  releasePorts,
  stopDevStack,
  writeOwnerFile,
  removeOwnerFileIfMine,
};
