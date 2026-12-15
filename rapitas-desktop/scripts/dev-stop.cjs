/** 開発スタックの明示停止。停止要求と終了確認を個別に記録する。 */
'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const vk = require('../../scripts/process-kill/verified-kill.cjs');

const GRACEFUL_WAIT_MS = 8_000;
const STOP_KILL_BUDGET_MS = 30_000;
const FINAL_RESERVE_MS = 4_000;
const FILES = ['dev.pid', 'frontend.pid', 'backend.pid'];

function httpPostStatusSync(port, route, timeoutMs) {
  const script = 'const r=require("http").request({hostname:"127.0.0.1",port:' +
    Number(port) + ',path:' + JSON.stringify(route) +
    ',method:"POST",headers:{"Content-Type":"application/json"}},s=>{process.stdout.write(String(s.statusCode));s.resume()});r.on("error",()=>process.exit(1));r.end()';
  const out = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
  });
  const status = Number(out.stdout?.trim());
  return out.status === 0 && status >= 100 && status <= 599 ? status : null;
}

function requestShutdown(port, deps, timeoutMs = 3_000) {
  try {
    const status = deps.httpPostStatus(port, '/agents/shutdown', timeoutMs);
    if (status == null) return 'unreachable';
    return status >= 200 && status < 300 ? 'accepted' : 'rejected';
  } catch {
    return 'unreachable';
  }
}

/** 従来のポート回収 API。明示停止では照会失敗を区別できる readListeners を使う。 */
function releasePorts(ports, deps) {
  const foreign = new Set();
  for (const port of ports) deps.prepare?.(port);
  for (let attempt = 0; attempt < 5; attempt++) {
    const pending = ports.filter((p) => !foreign.has(p) && deps.isListening(p));
    if (!pending.length || deps.now() >= (deps.deadline ?? Infinity)) break;
    let acted = false;
    for (const port of pending) {
      const pids = [...deps.listeningPids(port)];
      if (!pids.length) {
        deps.recoverGhost?.(port);
        acted = true;
      }
      for (const pid of pids) {
        if (!deps.isRapitasOwned(pid)) { foreign.add(port); continue; }
        if (deps.now() >= (deps.deadline ?? Infinity)) break;
        acted = true;
        try { deps.killPid(pid, port); } catch {}
      }
    }
    if (acted) deps.sleep(500);
  }
  const busy = ports.filter((p) => deps.isListening(p));
  return { free: ports.filter((p) => !busy.includes(p)), busy };
}

function readListeners(port, timeout) {
  if (process.platform !== 'win32') throw new Error('待ち受け一覧の取得に非対応');
  const raw = execFileSync('netstat.exe', ['-aon'], {
    encoding: 'utf8', timeout, windowsHide: true,
  });
  const lines = raw.trim().split(/\r?\n/).filter((line) => line.trim());
  // 見出しは OS の言語と文字コードに依存する。5 列以上と末尾の PID を確認し、
  // 言語に依存しない TCP/UDP のデータ行は省略せず個別に検査する。
  if (lines.length < 2 || !/^\s*(?!(?:TCP|UDP)\s)\S+(?:\s+\S+){3,}\s+PID\s*$/i.test(lines[1])) {
    throw new Error('netstat の一覧を解析できない');
  }
  const pids = [];
  for (const line of lines.slice(2)) {
    // UDP は状態列を持たず、接続済みの場合はリモート欄が *:* 以外になる。
    if (/^\s*UDP\s+\S+:\d+\s+\S+\s+\d+\s*$/i.test(line)) continue;
    const match = /^\s*TCP\s+\S+:(\d+)\s+\S+:\d+\s+(LISTENING|CLOSED|SYN_SENT|SYN_RECEIVED|ESTABLISHED|FIN_WAIT_1|FIN_WAIT_2|CLOSE_WAIT|CLOSING|LAST_ACK|TIME_WAIT|DELETE_TCB)\s+(\d+)\s*$/i.exec(line);
    if (!match) throw new Error('netstat の行を解析できない');
    if (Number(match[1]) === port && match[2].toUpperCase() === 'LISTENING') pids.push(Number(match[3]));
  }
  return pids;
}

const same = (a, b) => ['pid', 'birth', 'exe', 'startedAt'].every((key) => a[key] === b[key]);
const validBirth = (birth) => typeof birth === 'string' && /^\d+$/.test(birth);
const hasIdentity = (row) => validBirth(row.birth) && typeof row.exe === 'string' && !!vk.normExe(row.exe);
const matches = (expected, row) => hasIdentity(expected) && hasIdentity(row) &&
  !vk.identityMismatch(expected, row, true);

function inspect(expected, current) {
  if (!hasIdentity(expected) || (current && !hasIdentity(current))) return ['unresolved', 'no-identity', 'failed'];
  if (!current) return ['gone', null, 'settled'];
  if (!matches(expected, current)) return ['refused', 'identity-changed', 'protected'];
  return ['alive', 'still-running', 'failed'];
}

/** 新しい子を停止対象に加えるには、同じ一覧で親の身元を確認する。 */
function collect(rows, known, root, spec) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  for (const parent of known.values()) {
    if (parent.root !== root || !hasIdentity(parent)) continue;
    const current = byPid.get(parent.pid);
    const verified = current && matches(parent, current);
    for (const child of rows) {
      if (known.has(child.pid) || child.ppid !== parent.pid) continue;
      if (validBirth(child.birth) && BigInt(child.birth) < BigInt(parent.birth)) continue;
      if (!verified) {
        if (current && hasIdentity(current) && validBirth(child.birth) && BigInt(child.birth) >= BigInt(current.birth)) continue;
        // 親が一覧にいない場合も、再利用先が残した子と区別できない。
        known.set(child.pid, { ...child, exe: '', root, spec });
      } else known.set(child.pid, { ...child, root, spec });
    }
  }
}

function stopDevStack(opts, deps) {
  const steps = [];
  const report = (step, result, failed = false, targets) => {
    steps.push({ step, result, failed, ...(targets && { targets }) });
    deps.log?.('  ' + step + ': ' + result);
    for (const t of targets || []) {
      if (t.disposition !== 'settled') deps.log?.('    pid=' + t.pid + ' ' + t.result + ' why=' + t.why + ' (' + t.disposition + ')');
    }
  };
  const attempt = (step, fn, failed = true) => {
    try { return fn(); } catch (err) { report(step, 'error ' + err.message, failed); }
  };
  const budget = opts.budgetMs ?? STOP_KILL_BUDGET_MS;
  const deadline = deps.now() + budget;
  const strict = Boolean(deps.readProcesses);
  const stopUntil = strict ? deadline - Math.min(FINAL_RESERVE_MS, budget / 2) : deadline;
  const remaining = (until) => {
    const ms = Math.floor(until - deps.now());
    if (ms <= 0) throw new Error('budget-exceeded');
    return ms;
  };
  const required = opts.requiredPorts || opts.ports;
  const files = new Map();
  const known = new Map();
  const reported = new Set();
  const busyPorts = [];
  const table = (until) => {
    const rows = deps.readProcesses(remaining(until));
    if (!Array.isArray(rows)) throw new Error('不完全なプロセス一覧');
    return rows;
  };
  const discover = (rows) => {
    for (const name of FILES) collect(rows, known, name, 'descendant');
    for (const row of rows) {
      if (!known.has(row.pid) && deps.isStray(row)) {
        known.set(row.pid, { ...row, root: 'stray', spec: 'stray' });
      }
    }
    collect(rows, known, 'stray', 'descendant');
  };
  const setEvidence = (step, target, [result, why, disposition]) => {
    report(step, result, disposition === 'failed', [{ spec: target.spec, pid: target.pid, result, why, disposition }]);
  };
  const stopTarget = (info, step, tree, name) => {
    if (info.pid === deps.selfPid) return report(step, 'self', true);
    if (!hasIdentity(info)) return setEvidence(step, { ...info, spec: info.spec || 'pid-file' }, ['legacy', 'no-identity', 'failed']);
    if (deps.now() >= stopUntil) return report(step, 'budget-exceeded', true);
    const { result, failed, targets } = deps.killPidFile(info, { name, tree });
    const confirmed = targets?.some((t) => t.pid === info.pid && t.spec === 'pid-file');
    const invalid = (t) => !(
      (t.disposition === 'settled' && ['killed', 'gone'].includes(t.result)) ||
      (t.disposition === 'protected' && ['identity-changed', 'birth-mismatch', 'exe-mismatch'].includes(t.why))
    );
    report(step, result, failed || !confirmed || targets.some(invalid), targets);
    for (const t of targets || []) {
      reported.add(t.pid);
      if (strict && !known.has(t.pid)) report(step, '停止時に追加された対象の身元未確認 PID ' + t.pid, true);
    }
    if (!strict && confirmed && !failed && !targets.some(invalid) && ['killed', 'gone'].includes(result)) {
      attempt('remove ' + name, () => {
        const current = deps.readPidFile(name);
        if (current && !same(info, current)) return report('remove ' + name, 'replaced', true);
        if (current) attempt('remove ' + name, () => deps.removePidFile(name), false);
      });
    }
  };
  const read = (name, step) => {
    const info = attempt(step, () => {
      const value = deps.readPidFile(name);
      if (strict && value && known.has(value.pid)) throw new Error('重複した PID 記録 ' + value.pid);
      return value;
    });
    if (info === null) report(step, 'absent');
    if (info) known.set(info.pid, { ...info, root: name, spec: 'pid-file' });
    files.set(name, info);
  };
  const fileStop = (name, step, tree) => {
    if (!strict) read(name, step);
    const info = files.get(name);
    if (info) attempt(step, () => stopTarget(info, step, tree, name));
  };
  const [backendPort] = opts.ports;
  const listeners = (port, until) => deps.readListeners(port, remaining(until));
  const isListening = strict ? (port, until) => listeners(port, until).length > 0 : deps.isListening;
  const run = () => {
    if (strict) {
      for (const name of FILES) read(name, name === FILES[0] ? 'stop-dev-js' : 'stop ' + name);
      attempt('snapshot-processes', () => discover(table(stopUntil)));
    }
    fileStop(FILES[0], 'stop-dev-js', false);
    const asked = attempt('request-shutdown', () => {
      if (!strict) return isListening(backendPort) ? requestShutdown(backendPort, deps) : 'not-running';
      const pids = listeners(backendPort, stopUntil);
      if (!pids.length) return 'not-running';
      const rows = table(stopUntil);
      if (!pids.every((pid) => {
        const target = known.get(pid);
        const current = rows.find((row) => row.pid === pid);
        return target?.root === 'backend.pid' && current && matches(target, current);
      })) throw new Error('待ち受けプロセスの身元未確認');
      return requestShutdown(backendPort, deps, Math.min(3_000, remaining(stopUntil)));
    });
    if (asked) report('request-shutdown', asked);
    const until = Math.min(deps.now() + GRACEFUL_WAIT_MS, stopUntil);
    attempt('wait-port', () => {
      let result = 'skipped';
      if (asked === 'accepted') {
        while (deps.now() < until && isListening(backendPort, strict ? until : stopUntil)) {
          deps.sleep(Math.min(250, Math.max(0, until - deps.now())));
        }
        result = deps.now() >= until ? 'timeout' : 'closed';
      }
      report('wait-port', result);
    });
    for (const name of FILES.slice(1)) fileStop(name, 'stop ' + name, true);
    attempt('sweep-strays', () => {
      if (deps.now() >= stopUntil) return report('sweep-strays', 'budget-exceeded', true);
      if (strict) {
        discover(table(stopUntil));
        for (const target of known.values()) {
          if (reported.has(target.pid) || target.spec === 'pid-file') continue;
          attempt('stop-descendant', () => stopTarget(target, 'stop-descendant', false, target.root));
        }
      } else deps.sweepStrays();
      report('sweep-strays', 'done');
    });
  };
  const withBudget = deps.withKillBudget || ((_ms, fn) => (fn(), { exceeded: false }));
  const { exceeded } = withBudget(strict ? stopUntil - (deadline - budget) : budget, run);
  if (strict) {
    attempt('confirm-processes', () => {
      const rows = table(deadline - Math.min(1_500, budget / 4));
      discover(rows);
      for (const target of known.values()) {
        setEvidence('confirm-processes', target, inspect(target, rows.find((row) => row.pid === target.pid)));
      }
    });
    for (const [name, original] of files) {
      if (original === undefined) continue;
      attempt('remove ' + name, () => {
        const current = deps.readPidFile(name);
        if (current && (!original || !same(original, current))) report('remove ' + name, 'replaced', true);
      });
    }
    for (const [i, port] of opts.ports.entries()) {
      const step = 'confirm-port ' + port;
      attempt(step, () => {
        const until = deadline - Math.min(500, budget / (4 * opts.ports.length)) * (opts.ports.length - i - 1);
        const busy = listeners(port, until).length > 0;
        if (busy) busyPorts.push(port);
        report(step, busy ? 'busy' : 'free');
      }, required.includes(port));
    }
  } else {
    busyPorts.push(...releasePorts(opts.ports, { ...deps, deadline }).busy);
    report('release-ports', busyPorts.length ? 'busy ' + busyPorts.join(',') : 'free');
  }
  const failedSteps = [...new Set(steps.filter((s) => s.failed).map((s) => s.step))];
  const budgetExceeded = exceeded || deps.now() >= deadline;
  const portsFree = strict
    ? required.every((port) => steps.some((s) => s.step === 'confirm-port ' + port && s.result === 'free'))
    : !required.some((port) => busyPorts.includes(port));
  return { ok: portsFree && !failedSteps.length && !budgetExceeded, busyPorts, failedSteps, budgetExceeded, steps };
}

/** 本番だけが使う入出力。停止可能なポリシーは起動元から受け取る。 */
function stopFromCli({ ports, requiredPorts, readPidFile, owner, own, repoRoot, log }) {
  const scope = repoRoot.toLowerCase().replaceAll('\\', '/') + '/';
  const inServerDir = (cmd) => ['rapitas-frontend/', 'rapitas-backend/'].some((dir) => cmd.includes(scope + dir));
  const serverCommand = /server-main|server-entry|agent-worker|playwright-worker|whisper-daemon|postcss|next[\\/]|next-server|dev-with-cache-check|dev:stable/i;
  return stopDevStack({ ports, requiredPorts }, {
    selfPid: process.pid, now: Date.now, log, readPidFile, readListeners,
    sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    readProcesses: (timeoutMs) => vk.readTableSync({ timeoutMs }).rows,
    isStray: (row) => row.pid !== process.pid && /^(?:bun|node|cmd)(?:\.exe)?$/i.test(row.exe) &&
      serverCommand.test(row.cmd) && inServerDir(row.cmd.toLowerCase().replaceAll('\\', '/')),
    withKillBudget: owner.withKillBudget,
    killPidFile: (info, { tree }) => owner.killPidFileProcessDetailed(info, own('dev-cleanup', 'explicit stop', { tree })),
    httpPostStatus: httpPostStatusSync,
  });
}

module.exports = { stopDevStack, stopFromCli, requestShutdown, httpPostStatusSync, releasePorts };
