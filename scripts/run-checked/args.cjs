/**
 * run-checked/args
 *
 * Pure helpers for run-checked.cjs: argument parsing, the operator check and
 * small text helpers. Does not spawn or stop anything, and must not require
 * verified-kill (the vm tests of run-checked.cjs replace only that require).
 */
'use strict';

const DEFAULT_TAIL_LINES = 80;
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 0; // 0 = no timeout
// NOTE: A verifier's `bun test` runs printed a header and then nothing for 12
// minutes (2026-11-28); with no timeout run-checked waited forever and the
// verify phase stalled. Ten silent minutes is far past any healthy test file.
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
/** Operators that would let a later stage in the pipeline mask the real exit code. */
const REJECTED_OPERATORS = ['|', ';', '&', '\n', '\r'];

/**
 * Parse argv into wrapper options and the raw command string after `--`.
 *
 * @param {string[]} argv - Arguments after the script path / スクリプト以降の引数
 * @returns {{opts?: object, command?: string, error?: string}} Parsed result or an error / 解析結果かエラー
 */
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

/**
 * True when the command string contains a pipe/compound operator outside the wrapper's control.
 *
 * @param {string} command - Command to run / 実行するコマンド
 * @returns {boolean} Whether it must be rejected / 拒否すべきか
 */
function containsRejectedOperator(command) {
  return REJECTED_OPERATORS.some((op) => command.includes(op));
}

/**
 * File-name-safe slug of the command, for the log file name.
 *
 * @param {string} command - Command to run / 実行するコマンド
 * @returns {string} Slug / スラッグ
 */
function slugify(command) {
  return (
    command
      .slice(0, 40)
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'cmd'
  );
}

/**
 * The last `n` lines of `text`.
 *
 * @param {string} text - Text / テキスト
 * @param {number} n - Line count / 行数
 * @returns {string} Tail / 末尾
 */
function tailLines(text, n) {
  const lines = text.split('\n');
  return lines.length <= n ? text : lines.slice(-n).join('\n');
}

module.exports = {
  DEFAULT_TAIL_LINES,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  REJECTED_OPERATORS,
  parseArgs,
  containsRejectedOperator,
  slugify,
  tailLines,
};
