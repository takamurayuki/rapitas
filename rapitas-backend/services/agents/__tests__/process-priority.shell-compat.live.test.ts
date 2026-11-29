/**
 * process-priority.shell-compat.live.test
 *
 * Real cmd.exe round-trips through the shared launcher (Windows only). Every
 * expectation here must hold both before and after the launcher change, so
 * only public API of process-priority is used (task 1577).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'child_process';
import { spawnLowPriority } from '../process-priority';
import { killProcessTree } from '../verification/verify-command-runner';
import {
  escapeWindowsShellArg,
  escapeWindowsShellArgForTarget,
} from '../../../utils/common/windows-shell-escape';

const WINDOWS = process.platform === 'win32';
const NODE = `"${process.execPath}"`;
const DEFINED = 'RAPITAS_COMPAT_DEFINED';

let dir = '';
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of ['RAPITAS_VERIFY_QUIET', 'RAPITAS_KILL_AUDIT_DIR', DEFINED]) {
    saved[key] = process.env[key];
  }
  delete process.env.RAPITAS_VERIFY_QUIET;
  dir = mkdtempSync(join(tmpdir(), 'prio-compat-'));
  process.env.RAPITAS_KILL_AUDIT_DIR = dir;
  process.env[DEFINED] = 'expanded';
  const files: Record<string, string> = {
    'argv.js': 'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
    'echo.js': 'process.stdin.pipe(process.stdout);',
    'exit.js': 'process.exit(Number(process.argv[2]));',
    // Self-terminates after 50 s so a failed kill test leaves no orphan.
    'leaf.js': 'setTimeout(() => {}, 50000);',
    'tree.js': `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const leaf = spawn(process.execPath, [path.join(__dirname, 'leaf.js')], { stdio: 'ignore' });
fs.writeFileSync(path.join(__dirname, 'pids.json'), JSON.stringify([process.pid, leaf.pid]));
setTimeout(() => process.exit(0), 50000);`,
    'ok.cmd': '@echo off\r\necho from-cmd %1\r\n',
    'fail.cmd': '@echo off\r\nexit /b 5\r\n',
    'shim.cmd': `@echo off\r\n"${process.execPath}" "%~dp0argv.js" %*\r\n`,
  };
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function launch(command: string): ChildProcess {
  return spawnLowPriority(
    command,
    [],
    { shell: true, windowsHide: true, cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] },
    'RAPITAS_VERIFY_QUIET',
    { platform: process.platform },
  );
}

function run(
  command: string,
  input?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = launch(command);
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
    child.stdin?.end(input ?? '');
  });
}

async function argvOf(command: string): Promise<string[]> {
  const res = await run(command);
  expect(res.code).toBe(0);
  return JSON.parse(res.stdout) as string[];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

describe.skipIf(!WINDOWS)('シェル経由の起動の互換性', () => {
  test.each([
    ['成功', `${NODE} exit.js 0`, 0],
    ['スクリプトの非0', `${NODE} exit.js 7`, 7],
    ['負の終了コード', 'exit -1', 255],
    // The runtime reports the low 8 bits; the value is pinned, not the cause.
    ['8bit を超える値', 'exit 100000', 160],
    ['内部コマンド exit', 'exit 3', 3],
    ['存在しないコマンド', 'rapitas-no-such-command-1577', 1],
    ['|| の後の成功', `${NODE} exit.js 4 || ver >nul`, 0],
    ['& の後の失敗', `ver >nul & ${NODE} exit.js 6`, 6],
  ])(
    '終了コード: %s',
    async (_name, command, expected) => {
      expect((await run(command)).code).toBe(expected);
    },
    20_000,
  );

  test('stdin: 日本語を含む約100KBが往復して一致する', async () => {
    const input = '日本語の入力 stdin 往復 & | < > ^ %PATH% !\n'.repeat(1800);
    expect(Buffer.byteLength(input)).toBeGreaterThan(90_000);
    const res = await run(`${NODE} echo.js`, input);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(input);
  }, 20_000);

  test('引数: 空白・引用符・末尾の円記号・記号をエスケープして渡す', async () => {
    const args = [
      'with space',
      'qu"ote',
      'trail\\',
      '& | < > ^ % ! ( ) , ; =',
      `%${DEFINED}%`,
      '%RAPITAS_COMPAT_UNDEFINED%',
      '100%',
      '日本語 引数',
      '',
    ];
    // One cmd.exe parse reaches a native executable, hence one caret layer.
    const escaped = args.map((a) => escapeWindowsShellArgForTarget(process.execPath, a));
    expect(await argvOf(`${NODE} argv.js ${escaped.join(' ')}`)).toEqual(args);
  }, 20_000);

  test('引数: 引用符の中の記号と、定義済み・未定義の %VAR% は変更前と同じ', async () => {
    const command = `${NODE} argv.js "a b" "x&y|z<w>v" "c^d" "(e),;=" "%${DEFINED}%" "%RAPITAS_COMPAT_UNDEFINED%" "50%" "!x!"`;
    expect(await argvOf(command)).toEqual([
      'a b',
      'x&y|z<w>v',
      'c^d',
      '(e),;=',
      'expanded',
      '%RAPITAS_COMPAT_UNDEFINED%',
      '50%',
      '!x!',
    ]);
  }, 20_000);

  test('引数: 引用符の外の ^ と %VAR% は変更前と同じ解釈になる', async () => {
    expect(await argvOf(`${NODE} argv.js a^&b %${DEFINED}% %errorlevel%`)).toEqual([
      'a&b',
      'expanded',
      '0',
    ]);
  }, 20_000);

  test('シェル構文: &&・パイプ・リダイレクト', async () => {
    const res = await run(
      `echo first> out.txt && type out.txt && echo second| ${NODE} echo.js && ${NODE} exit.js 0`,
    );
    expect(res.code).toBe(0);
    expect(res.stdout.replace(/[ \r]/g, '')).toBe('first\nsecond\n');
    expect(readFileSync(join(dir, 'out.txt'), 'utf8')).toMatch(/^first ?\r\n$/);
  }, 20_000);

  test('シェル構文: chcp と .cmd シム向けの二重エスケープ引数 (Codex 形式)', async () => {
    const args = ['a b', 'x&y', 'qu"ote', '%PATH%', '(p)^!'];
    const escaped = args.map((a) => escapeWindowsShellArg(a, true)).join(' ');
    expect(await argvOf(`chcp 65001 >nul && "${join(dir, 'shim.cmd')}" ${escaped}`)).toEqual(args);
  }, 20_000);

  test('.cmd: 終了して close が届き、exit /b の値が伝わる', async () => {
    const ok = await run(`"${join(dir, 'ok.cmd')}" one`);
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim()).toBe('from-cmd one');
    expect((await run(`"${join(dir, 'fail.cmd')}"`)).code).toBe(5);
  }, 20_000);

  test('包めない形状: 改行と %名前: を含むコマンドの出力は変更前と同じ', async () => {
    const newline = await run('echo one\necho two');
    expect(newline.code).toBe(0);
    expect(newline.stdout.trim()).toBe('one');
    expect(await argvOf(`${NODE} argv.js %${DEFINED}:~0,3%`)).toEqual(['exp']);
  }, 20_000);

  test('停止: killProcessTree で孫まで消える', async () => {
    const child = launch(`${NODE} tree.js`);
    const pidFile = join(dir, 'pids.json');
    const closed = new Promise((r) => child.once('close', r));
    expect(await waitFor(() => existsSync(pidFile), 10_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[];
    expect(pids.map(alive)).toEqual([true, true]);
    killProcessTree(child);
    expect(await waitFor(() => pids.every((pid) => !alive(pid)), 20_000)).toBe(true);
    await closed;
  }, 45_000);
});
