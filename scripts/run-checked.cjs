#!/usr/bin/env node
/**
 * run-checked.cjs
 *
 * Runs a single shell command and guarantees the wrapper process's own exit
 * code equals the child's real exit code — no matter how much output the
 * command produces. Exists because agents piping verification commands
 * through `| tail` / `| head` lose the original exit code (Git Bash has
 * `pipefail` disabled by default, so `false | tail -1` exits 0). Full output
 * is written to a log file; the console only shows the last N lines.
 *
 * Rejects pipe/compound shell operators (`|`, `;`, `&&`, `||`) up front so a
 * command like `tsc --noEmit | tail -30` cannot silently swallow the real
 * exit code — it is refused (exit 2) instead of executed.
 *
 * Usage:
 *   node scripts/run-checked.cjs -- <command...>
 *   node scripts/run-checked.cjs --tail-lines 80 --heartbeat-ms 30000 --timeout-ms 180000 -- <command...>
 *   --idle-timeout-ms N  stop the command after N ms with no output (default 10 min, 0 = off)
 *
 * Exit codes:
 *   <child's own code>  the command ran to completion
 *   124                 timed out, or silent past the idle limit (child killed)
 *   127                 failed to spawn the command
 *   2                   rejected: command contains a pipe/compound operator
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const vk = require('./process-kill/verified-kill.cjs');
const { shouldStopForIdle, idleTickMs } = require('./run-checked/idle.cjs');
const { deferIdentityRead } = require('./run-checked/deferred-identity.cjs');

const {
  parseArgs,
  containsRejectedOperator,
  slugify,
  tailLines,
  REJECTED_OPERATORS,
} = require('./run-checked/args.cjs');

// NOTE: Was 5 s. One budget covers the full process-table read (with the port
// 3001 owner query) and the stop PowerShell; the read alone took over 3 s on
// the Windows CI runner and up to 7.8 s locally, so a 5 s budget left the
// silent command running as table-unavailable (task 1649).
const STOP_BUDGET_MS = 30_000;
const MAX_TAIL_CHARS = 64 * 1024;

/**
 * The child's descendants right now, by identity, so they can still be
 * killed after the shell between them has exited.
 *
 * @param {import('node:child_process').ChildProcess} child - Spawned command / 起動したコマンド
 * @returns {Array<{pid: number, birth: string, spec: string}>} Descendants / 子孫
 */
function captureTree(child, deadlineMs = Date.now() + STOP_BUDGET_MS) {
  try {
    const root = vk.getSpawnIdentity(child)?.identity;
    const timeoutMs = deadlineMs - Date.now();
    if (!root || timeoutMs <= 0) return [];
    const table = vk.readTableSync({ timeoutMs });
    const current = table.rows.find((r) => r.pid === root.pid);
    if (!current || vk.identityMismatch(root, current, true)) return [];
    return vk.listDescendants(table.rows, child.pid).map((d) => ({ ...d, spec: 'descendant' }));
  } catch {
    return [];
  }
}

/**
 * Best-effort recursive kill so a `shell:true` child's grandchildren don't
 * survive a timeout.
 *
 * NOTE: Was `taskkill /t /f` and `process.kill(-pid)` by PID. Now the shared
 * identity-verified kill (task 1575): the root must still be the child we
 * spawned, descendants are followed by birth order, and the kill is audited.
 * 共通停止の結果を最終判断とする。
 *
 * @param {import('node:child_process').ChildProcess} child - Spawned command / 起動したコマンド
 * @param {Array<object>} [remembered] - Descendants captured earlier / 事前に取った子孫
 */
function killTree(child, remembered = [], deadlineMs = Date.now() + STOP_BUDGET_MS) {
  if (!child || !Number.isInteger(child.pid) || child.pid <= 0) return;
  const root = vk.getSpawnIdentity(child)?.identity;
  try {
    vk.verifiedKillSync({
      targets: [{ ...root, pid: child.pid, spec: 'root' }, ...remembered],
      tree: true,
      strictBirth: true,
      unverifiedAs: 'unresolved',
      source: 'run-checked',
      reason: 'command timed out',
      timeoutMs: STOP_BUDGET_MS,
      deadlineMs,
    });
  } catch (err) {
    process.stderr.write(
      `[RUN-CHECKED] PID ${child.pid} の停止結果を確認できません: ${String(err)}\n`,
    );
  }
}

/**
 * Read the child's identity again when the spawn-time read failed or missed
 * its ceiling, so the stop has a birth to verify. Our ChildProcess handle
 * pins the PID until `exit`, and `recordSpawnIdentitySync` discards a read
 * that finishes after `exit` (spawn-registry.cjs), so a reused PID is never
 * adopted. Failures are swallowed: the stop then stays `unresolved`.
 *
 * @param {import('node:child_process').ChildProcess} child - Spawned command / 起動したコマンド
 * @param {number} deadlineMs - Stop deadline / 停止の締切
 */
function rereadIdentity(child, deadlineMs) {
  if (deadlineMs - Date.now() <= 0) return;
  try {
    vk.recordSpawnIdentitySync(child, (pid) => {
      const t = vk.readTableSync({ pids: [pid], timeoutMs: deadlineMs - Date.now() });
      return (t.rows || []).find((r) => r.pid === pid) || null;
    });
  } catch {}
}

function main() {
  const argv = process.argv.slice(2);
  const { error, opts, command } = parseArgs(argv);
  if (error) {
    process.stderr.write(`[RUN-CHECKED] ${error}\n`);
    process.exitCode = 2;
    return;
  }
  if (containsRejectedOperator(command)) {
    process.stderr.write(
      `[RUN-CHECKED] rejected: command contains a pipe/compound operator (${REJECTED_OPERATORS.join(' ')}). ` +
        'Run the command directly, or put multi-step logic in a script file and pass its path instead.\n',
    );
    process.exitCode = 2;
    return;
  }

  const logDir = path.resolve(process.cwd(), '.verification-logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logPath = path.join(logDir, `${Date.now()}_${slugify(command)}.log`);
  const logFd = fs.openSync(logPath, 'a');
  const startedAt = Date.now();
  let childOutputBytes = 0;
  let lastOutputAt = startedAt;
  const write = (text) => {
    fs.writeSync(logFd, text);
  };
  write(
    `[RUN-CHECKED] command=${command}\n[RUN-CHECKED] cwd=${process.cwd()}\n[RUN-CHECKED] started\n`,
  );

  let child;
  try {
    child = spawn(command, {
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
  } catch {
    process.stderr.write('[RUN-CHECKED] failed to spawn command\n');
    fs.closeSync(logFd);
    process.exitCode = 127;
    return;
  }

  // NOTE: Was read right after spawn for every command. Each read launches a PowerShell, and
  // most commands end in under a second, so it is now read only for one that keeps running. A
  // stop that comes first reads it itself (stopChild → rereadIdentity).
  const identityRead = deferIdentityRead(child, (c) => vk.recordSpawnIdentity(c));

  let consoleTail = '';
  const appendTail = (text) => {
    consoleTail = tailLines(consoleTail + text, opts.tailLines).slice(-MAX_TAIL_CHARS);
  };
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    stream?.on('data', (buf) => {
      childOutputBytes += buf.length;
      lastOutputAt = Date.now();
      write(buf);
      appendTail(decoder.write(buf));
    });
    stream?.on('end', () => appendTail(decoder.end()));
  }
  let spawnFailed = false;
  child.on('error', () => {
    spawnFailed = true;
    process.stderr.write('[RUN-CHECKED] failed to spawn command\n');
  });

  const heartbeat =
    opts.heartbeatMs > 0
      ? setInterval(() => {
          const line = `[RUN-CHECKED] heartbeat elapsedMs=${Date.now() - startedAt} lastOutputBytes=${childOutputBytes}\n`;
          write(line);
          process.stdout.write(line);
        }, opts.heartbeatMs)
      : null;

  let timedOut = false;
  let idledOut = false;
  const stopChild = async () => {
    // A read not yet started must not replace the record the stop is about to make.
    identityRead.cancel();
    const waited = await vk.awaitSpawnIdentity(child, STOP_BUDGET_MS).catch(() => null);
    const deadlineMs = Date.now() + STOP_BUDGET_MS;
    if (!waited?.identity) rereadIdentity(child, deadlineMs);
    const remembered = process.platform === 'win32' ? [] : captureTree(child, deadlineMs);
    killTree(child, remembered, deadlineMs);
    setImmediate(() => finish(null, true));
  };
  const idleTimer =
    opts.idleTimeoutMs > 0
      ? setInterval(() => {
          if (
            timedOut ||
            idledOut ||
            !shouldStopForIdle(Date.now(), lastOutputAt, opts.idleTimeoutMs)
          )
            return;
          idledOut = true;
          const line = `[RUN-CHECKED] no output for ${opts.idleTimeoutMs}ms — stopping the command
`;
          write(line);
          process.stdout.write(line);
          void stopChild();
        }, idleTickMs(opts.idleTimeoutMs))
      : null;
  const timeoutTimer =
    opts.timeoutMs > 0
      ? setTimeout(() => {
          if (idledOut) return;
          timedOut = true;
          void stopChild();
        }, opts.timeoutMs)
      : null;

  let finalized = false;
  function finish(code, detach = false) {
    if (finalized) return;
    finalized = true;
    if (detach) {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
    identityRead.cancel();
    if (heartbeat) clearInterval(heartbeat);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (idleTimer) clearInterval(idleTimer);
    const finalCode = spawnFailed ? 127 : timedOut || idledOut ? 124 : (code ?? 1);
    const truncated = childOutputBytes > Buffer.byteLength(consoleTail);
    if (truncated) {
      const notice = `[RUN-CHECKED] output truncated: full log at ${logPath}\n`;
      write(notice);
      process.stdout.write(notice);
    }
    process.stdout.write(consoleTail);
    const reason = timedOut ? ' (timeout)' : idledOut ? ' (idle)' : '';
    const summary = `[RUN-CHECKED] exitCode=${finalCode}${reason}\n`;
    write(summary);
    process.stdout.write(summary);
    fs.closeSync(logFd);
    process.exitCode = finalCode;
  }
  child.on('close', (code) => finish(code));
}

main();
