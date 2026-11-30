/**
 * windows-priority-cases
 *
 * Shared fixture of the Windows live tests (task 1577): scripts, launch shapes and a
 * runner using only the public launcher, so it runs against old and new code.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, type ChildProcess, type SpawnOptions } from 'child_process';
import { spawnLowPriority } from '../process-priority';

/** Quoted path of the runtime used for every fixture script. */
export const RUNTIME = `"${process.execPath}"`;
export const CASE_VALUE = 'RAPITAS_CASE_VALUE';
export const ALT_PRIORITY = 'RAPITAS_CASE_ALT_PRIORITY';

// Every fixture process ends by itself, so a failed test leaves no orphan.
const SCRIPTS: Record<string, string> = {
  'argv.js': 'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
  'echo.js': `process.stderr.write('echo-stderr 日本語\\n'); process.stdin.pipe(process.stdout);`,
  'exit.js': 'process.exit(Number(process.argv[2]));',
  // Reports priorities at the first moment, with no waiting or retry.
  'observe.js': `const os = require('node:os');
const { execFileSync } = require('node:child_process');
const body = os.getPriority();
const shell = os.getPriority(process.ppid);
const code = 'console.log(require("node:os").getPriority())';
const grandchild = Number(execFileSync(process.execPath, ['-e', code]).toString());
const outer = process.env.${ALT_PRIORITY};
const shells = outer === undefined ? [shell] : [shell, Number(outer)];
console.log(JSON.stringify({ shells, body, grandchild }));
process.exit(Number(process.argv[2] ?? 0));`,
  'leaf.js': `const fs = require('node:fs');
fs.writeFileSync(process.argv[2] + '.leaf', JSON.stringify({ token: process.argv[3], pid: process.pid, ppid: process.ppid }));
setTimeout(() => {}, 50000);`,
  'tree.js': `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const [prefix, token] = process.argv.slice(2);
spawn(process.execPath, [path.join(__dirname, 'leaf.js'), prefix, token], { stdio: 'ignore' });
fs.writeFileSync(prefix + '.child', JSON.stringify({ token, pid: process.pid, ppid: process.ppid }));
setTimeout(() => process.exit(0), 50000);`,
  // A shell that is not cmd.exe: it receives \`-c <command>\` and delegates.
  'altshell.js': `const os = require('node:os');
const { spawnSync } = require('node:child_process');
const [flag, command] = process.argv.slice(2);
if (flag !== '-c') process.exit(97);
const env = { ...process.env, ${ALT_PRIORITY}: String(os.getPriority()) };
const result = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', '"' + command + '"'], {
  stdio: 'inherit', env, windowsVerbatimArguments: true,
});
process.exit(result.status === null ? 1 : result.status);`,
  'ok.cmd': '@echo off\r\necho from-cmd %1\r\n',
  'fail.cmd': '@echo off\r\nexit /b 5\r\n',
  'shim.cmd': `@echo off\r\n${RUNTIME} "%~dp0argv.js" %*\r\n`,
};

/** A temporary directory with every fixture script. */
export interface Workspace {
  dir: string;
  altShell: string;
  /** A copy of cmd.exe under a path with spaces and symbols. */
  oddComSpec: string;
  remove: () => void;
}

/**
 * Compile a dependency-free script into an executable.
 *
 * @param source - Entry file. / 入力
 * @param outfile - Executable to write. / 出力
 */
export function compileFixture(source: string, outfile: string): void {
  const built = spawnSync(process.execPath, ['build', '--compile', source, '--outfile', outfile], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (built.status !== 0) throw new Error(`fixture build failed: ${built.stderr}`);
}

/**
 * Create the fixture directory.
 *
 * @returns The workspace; call `remove` when done. / 作業領域
 */
export function createWorkspace(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), 'prio-case-'));
  for (const [name, body] of Object.entries(SCRIPTS)) writeFileSync(join(dir, name), body);
  const altShell = join(dir, 'altshell.exe');
  compileFixture(join(dir, 'altshell.js'), altShell);
  const odd = join(dir, 'sp ace & (1)');
  mkdirSync(odd);
  const oddComSpec = join(odd, 'cmd.exe');
  copyFileSync(process.env.ComSpec as string, oddComSpec);
  return {
    dir,
    altShell,
    oddComSpec,
    remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  };
}

/** One way to launch a shell command. */
export interface LaunchShape {
  name: string;
  /** Turn a plain command into this shape. */
  command: (body: string) => string;
  options?: (ws: Workspace) => SpawnOptions;
  /** ComSpec of the launching process for this shape. */
  comSpec?: (ws: Workspace) => string;
}

/** A plain shape whose working directory does not exist. */
export const missingCwdShape = (cwd: string): LaunchShape => ({
  name: 'missing-cwd',
  command: (body) => body,
  options: () => ({ cwd }),
});

// cmd.exe accepts 8191 characters; 8050 is runnable but too long once wrapped.
const LONG_COMMAND_LENGTH = 8050;

/** Every shape that must not go through `start`, and the plain one first. */
export const SHAPES: LaunchShape[] = [
  { name: '通常形状', command: (body) => body },
  { name: 'LF', command: (body) => `${body}\necho second-line` },
  // cmd.exe drops a lone CR, so a space keeps the following word separate.
  { name: 'CR', command: (body) => `${body} \recho second-line` },
  { name: 'CRLF', command: (body) => `${body}\r\necho second-line` },
  { name: '部分文字列の %NAME:', command: (body) => `${body} %${CASE_VALUE}:~0,3%` },
  { name: '置換の %NAME:', command: (body) => `${body} %${CASE_VALUE}:pan=%` },
  { name: '%VAR% と ! と ^', command: (body) => `${body} %${CASE_VALUE}% !x! a^&b` },
  { name: '制御演算子とリダイレクト', command: (body) => `ver >nul && ${body}` },
  { name: '8100文字超', command: (body) => `${body} `.padEnd(LONG_COMMAND_LENGTH, 'a') },
  {
    name: '文字列 shell (cmd.exe)',
    command: (body) => body,
    options: () => ({ shell: process.env.ComSpec as string }),
  },
  {
    name: '文字列 shell (代替シェル)',
    command: (body) => body,
    options: (ws) => ({ shell: ws.altShell }),
  },
  { name: '空白と記号入り ComSpec', command: (body) => body, comSpec: (ws) => ws.oddComSpec },
  {
    name: '定義済み ERRORLEVEL',
    command: (body) => body,
    options: () => ({ env: { ...process.env, ERRORLEVEL: '9' } }),
  },
];

/**
 * Launch a command through the public low-priority launcher.
 *
 * @param ws - Fixture workspace (default cwd). / 作業領域
 * @param command - Command line. / コマンド
 * @param shape - Shape supplying options and ComSpec. / 形状
 * @returns The child with piped stdio. / 子プロセス
 */
export function launchShape(ws: Workspace, command: string, shape?: LaunchShape): ChildProcess {
  const original = process.env.ComSpec as string;
  if (shape?.comSpec) process.env.ComSpec = shape.comSpec(ws);
  try {
    return spawnLowPriority(
      command,
      [],
      {
        shell: true,
        windowsHide: true,
        cwd: ws.dir,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...shape?.options?.(ws),
      },
      'RAPITAS_VERIFY_QUIET',
      // The post-spawn lowering is suppressed: only the born priority counts.
      { platform: process.platform, setPriority: () => {} },
    );
  } finally {
    process.env.ComSpec = original;
  }
}

/**
 * Poll until a condition holds.
 *
 * @param check - Condition. / 条件
 * @param timeoutMs - Upper bound. / 上限
 * @returns The last value of the condition. / 最後の判定
 */
export async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

let sequence = 0;

/**
 * Start root → shell(s) → child → grandchild and wait for both ready notices.
 *
 * @param ws - Fixture workspace. / 作業領域
 * @param shape - Launch shape; omitted means the plain one. / 形状
 * @returns The child, its close promise, the notices and the owned tree. / 起動した木
 */
export async function startTree(ws: Workspace, shape?: LaunchShape) {
  sequence += 1;
  const prefix = join(ws.dir, `tree-${sequence}`);
  const token = `${process.pid}-${Date.now()}-${sequence}`;
  const body = `${RUNTIME} tree.js "${prefix}" ${token}`;
  const spawnedAt = Date.now();
  const child = launchShape(ws, shape ? shape.command(body) : body, shape);
  const closed = new Promise((r) => child.once('close', r));
  const files = [`${prefix}.child`, `${prefix}.leaf`];
  const ready = () => files.every((f) => existsSync(f) && readFileSync(f, 'utf8').endsWith('}'));
  if (!(await waitFor(ready, 20_000))) throw new Error('fixture tree did not become ready');
  const notices = files.map(
    (f) => JSON.parse(readFileSync(f, 'utf8')) as { token: string; pid: number; ppid: number },
  );
  const tree = { rootPid: child.pid as number, rootExe: child.spawnfile, spawnedAt, token };
  return { child, closed, notices, tree };
}

/** Exit codes the shell must report: name, command, code. */
export const EXIT_CASES: Array<[string, string, number]> = [
  ['成功', `${RUNTIME} exit.js 0`, 0],
  ['スクリプトの非0', `${RUNTIME} exit.js 7`, 7],
  ['負の終了コード', 'exit -1', 255],
  // The runtime reports the low 8 bits; the value is pinned, not the cause.
  ['8bit を超える値', 'exit 100000', 160],
  ['内部コマンド exit', 'exit 3', 3],
  ['存在しないコマンド', 'rapitas-no-such-command-1577', 1],
  ['|| の後の成功', `${RUNTIME} exit.js 4 || ver >nul`, 0],
  ['& の後の失敗', `ver >nul & ${RUNTIME} exit.js 6`, 6],
];

/**
 * Signal-0 liveness probe.
 *
 * @param pid - Process id. / PID
 * @returns True while the process exists. / 存在すれば true
 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Exit code and captured output of one launch. */
export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run a command to completion.
 *
 * @param ws - Fixture workspace. / 作業領域
 * @param command - Command line. / コマンド
 * @param extra - Shape and stdin text. / 形状と標準入力
 * @returns Exit code and output. / 終了コードと出力
 */
export function runShape(
  ws: Workspace,
  command: string,
  extra: { shape?: LaunchShape; input?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = launchShape(ws, command, extra.shape);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', (d: Buffer) => out.push(d));
    child.stderr?.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString(),
        stderr: Buffer.concat(err).toString(),
      }),
    );
    child.stdin?.end(extra.input ?? '');
  });
}
