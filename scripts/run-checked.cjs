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

const DEFAULT_TAIL_LINES = 80;
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 0; // 0 = no timeout
// NOTE: A verifier's `bun test` runs printed a header and then nothing for 12
// minutes (2026-11-28); with no timeout run-checked waited forever and the
// verify phase stalled. Ten silent minutes is far past any healthy test file.
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const STOP_BUDGET_MS = 5_000;
const MAX_TAIL_CHARS = 64 * 1024;
/** Operators that would let a later stage in the pipeline mask the real exit code. */
const REJECTED_OPERATORS = ['|', ';', '&', '\n', '\r'];

/** Parses argv into wrapper options and the raw command string after `--`. */
function parseArgs(argv) {
  const sep = argv.indexOf('--');
  if (sep === -1 || sep === argv.length - 1) {
    return { error: 'Usage: node scripts/run-checked.cjs [options] -- <command...>' };
  }
  const optArgs = argv.slice(0, sep);
  const command = argv.slice(sep + 1).join(' ');
  const opts = {
    tailLines: DEFAULT_TAIL_LINES,
    heartbeatMs: DEFAULT_HEARTBEAT_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  };
  for (let i = 0; i < optArgs.length; i += 1) {
    const arg = optArgs[i];
    const key = {
      '--tail-lines': 'tailLines',
      '--heartbeat-ms': 'heartbeatMs',
      '--timeout-ms': 'timeoutMs',
      '--idle-timeout-ms': 'idleTimeoutMs',
    }[arg];
    if (!key) return { error: `Unknown option: ${arg}` };
    const value = Number(optArgs[++i]);
    if (
      !Number.isSafeInteger(value) ||
      value < (key === 'tailLines' ? 1 : 0) ||
      value > 2147483647
    ) {
      return { error: `Invalid value for ${arg}` };
    }
    opts[key] = value;
  }
  return { opts, command };
}

/** True when the command string contains a pipe/compound operator outside the wrapper's control. */
function containsRejectedOperator(command) {
  return REJECTED_OPERATORS.some((op) => command.includes(op));
}

function slugify(command) {
  return (
    command
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'cmd'
  );
}

function tailLines(text, n) {
  const lines = text.split('\n');
  return lines.length <= n ? text : lines.slice(-n).join('\n');
}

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
    // Exact identity, read in the background while our handle pins the PID.
    vk.recordSpawnIdentity(child);
  } catch {
    process.stderr.write('[RUN-CHECKED] failed to spawn command\n');
    fs.closeSync(logFd);
    process.exitCode = 127;
    return;
  }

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
    await vk.awaitSpawnIdentity(child, STOP_BUDGET_MS).catch(() => null);
    const deadlineMs = Date.now() + STOP_BUDGET_MS;
    const remembered = process.platform === 'win32' ? [] : captureTree(child, deadlineMs);
    killTree(child, remembered, deadlineMs);
    setImmediate(() => finish(null, true));
  };
  const idleTimer =
    opts.idleTimeoutMs > 0
      ? setInterval(
          () => {
            if (timedOut || idledOut || Date.now() - lastOutputAt < opts.idleTimeoutMs) return;
            idledOut = true;
            const line = `[RUN-CHECKED] no output for ${opts.idleTimeoutMs}ms — stopping the command
`;
            write(line);
            process.stdout.write(line);
            void stopChild();
          },
          Math.min(1000, Math.max(50, Math.floor(opts.idleTimeoutMs / 4))),
        )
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
