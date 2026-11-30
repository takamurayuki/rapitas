/**
 * WindowsShellPriorityBootstrap
 *
 * The relay used for shell commands that cannot go through `start`: a small Bun
 * process lowers ITSELF to BELOW_NORMAL, checks it, and only then spawns the
 * original shell, which inherits the class from birth. This module holds the
 * fixed relay code and the request protocol; it does not spawn anything.
 */
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SpawnOptions } from 'child_process';

/** Environment prefix of the relay request; never passed on to the target. */
const REQUEST_PREFIX = 'RAPITAS_SHELL_BOOTSTRAP_';
/** One variable holds at most 32767 characters on Windows. */
export const REQUEST_CHUNK_LENGTH = 30_000;
/** Exit code when the relay could not start the target. */
export const BOOTSTRAP_FAILURE_EXIT = 125;
// Variables that would change how the relay itself runs. The target still gets
// them: its environment is restored from the request.
const RUNTIME_OPTION_VARS = /^(BUN_.*|NODE_OPTIONS)$/i;

/**
 * Fixed relay program (`bun -e`). Data only arrives through the environment, so
 * a command is never parsed as code and never appears in the relay's argv.
 * NOTE: Kept as plain JavaScript text: compiled builds have no source files.
 */
export const BOOTSTRAP_CODE = `
const os = require('node:os');
const { spawn } = require('node:child_process');
const fail = (message) => {
  process.stderr.write('[rapitas-priority] ' + message + '\\n');
  process.exit(${BOOTSTRAP_FAILURE_EXIT});
};
try {
  const env = process.env;
  const count = Number(env.${REQUEST_PREFIX}COUNT);
  let encoded = '';
  for (let i = 0; i < count; i += 1) encoded += env['${REQUEST_PREFIX}' + i];
  const request = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  os.setPriority(0, request.priority);
  if (os.getPriority() !== request.priority) {
    fail('priority was not applied; the command was not started');
  } else {
    if (request.comSpec === null) delete env.ComSpec;
    else env.ComSpec = request.comSpec;
    const child = spawn(request.file, request.args, { ...request.options, stdio: 'inherit' });
    child.on('error', (err) => fail(err.message));
    child.on('exit', (code) => process.exit(code === null ? 1 : code));
  }
} catch (err) {
  fail(String((err && err.message) || err));
}
`;

/** What `spawn` / `execFile` is really called with. */
export interface BootstrapLaunch<O> {
  file: string;
  args: string[];
  options: O;
}

/** The options of the original launch that the relay reads or replaces. */
export type RelayableOptions = Pick<
  SpawnOptions,
  'shell' | 'env' | 'cwd' | 'argv0' | 'windowsHide' | 'windowsVerbatimArguments'
>;

/** A directory users cannot write to, with no .env or bunfig.toml. */
function neutralDirectory(): string {
  const system32 = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32`;
  // Unit tests build Windows launches on other platforms.
  return existsSync(system32) ? system32 : path.dirname(process.execPath);
}

function relayEnvironment(target: Record<string, string>, request: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(target)) {
    // Windows の変数名は大小文字を区別しない。中継側だけを予約し、
    // 利用者の同名変数は要求内に保持して対象へ復元する。
    if (!RUNTIME_OPTION_VARS.test(name) && !name.toUpperCase().startsWith(REQUEST_PREFIX)) {
      env[name] = value;
    }
  }
  const encoded = Buffer.from(request, 'utf8').toString('base64');
  const count = Math.ceil(encoded.length / REQUEST_CHUNK_LENGTH);
  env[`${REQUEST_PREFIX}COUNT`] = String(count);
  for (let i = 0; i < count; i += 1) {
    const start = i * REQUEST_CHUNK_LENGTH;
    env[`${REQUEST_PREFIX}${i}`] = encoded.slice(start, start + REQUEST_CHUNK_LENGTH);
  }
  // A compiled backend runs as the Bun CLI instead of its bundled entry point.
  env.BUN_BE_BUN = '1';
  return env as NodeJS.ProcessEnv;
}

/**
 * Describe the relay launch that runs `file args` with the original options
 * from a process that is already BELOW_NORMAL.
 *
 * @param file - The original command (a shell command line). / 元のコマンド
 * @param args - The original arguments. / 元の引数
 * @param options - spawn / execFile options of the original launch. / 元のオプション
 * @returns The launch to hand to `spawn` or `execFile`; cwd and stdio stay on it. / 中継の起動内容
 */
export function buildBootstrapLaunch<O extends RelayableOptions>(
  file: string,
  args: string[],
  options: O,
): BootstrapLaunch<O> {
  const target: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.env ?? process.env)) {
    if (value !== undefined) target[name] = value;
  }
  const given: string | URL = (options as RelayableOptions).cwd ?? process.cwd();
  const cwd = path.resolve(given instanceof URL ? fileURLToPath(given) : given);
  const request = JSON.stringify({
    priority: os.constants.priority.PRIORITY_BELOW_NORMAL,
    file,
    args,
    // The shell is chosen from OUR ComSpec, not from the target environment.
    comSpec: process.env.ComSpec ?? null,
    options: {
      shell: options.shell,
      cwd,
      env: target,
      windowsHide: options.windowsHide,
      argv0: options.argv0,
      windowsVerbatimArguments: options.windowsVerbatimArguments,
    },
  });
  const outer: O = { ...options, shell: false, env: relayEnvironment(target, request) };
  delete outer.argv0;
  delete outer.windowsVerbatimArguments;
  // NOTE: Bun reads .env and bunfig.toml (which can preload code) from its cwd,
  // so the relay must not run in the target's. A missing cwd is left on the
  // launch so the caller gets the same spawn error as without the relay.
  if (existsSync(cwd)) outer.cwd = neutralDirectory();
  return { file: process.execPath, args: ['--no-env-file', '-e', BOOTSTRAP_CODE], options: outer };
}
