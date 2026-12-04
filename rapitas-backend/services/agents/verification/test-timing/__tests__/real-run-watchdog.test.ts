/**
 * real-run-watchdog.test
 *
 * The watchdog must fail a run whose event loop is blocked past the cap, and must
 * leave a disarmed or unrelated process alone (task 1784). Cases that need a real
 * /proc run on Linux only; the command assembly is checked on every OS.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { armWatchdog, buildWatchdogCommand, parseStartTime } from './real-run-watchdog';

const onLinux = test.if(process.platform === 'linux');
const MODULE = join(import.meta.dir, 'real-run-watchdog.ts').replace(/\\/g, '/');
const dirs: string[] = [];

function workDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-watchdog-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs a bun script to its end, collecting stderr. */
function runScript(lines: string[]) {
  const dir = workDir();
  const script = join(dir, 'child.ts');
  writeFileSync(script, [`import { armWatchdog } from '${MODULE}';`, ...lines].join('\n'), 'utf8');
  return new Promise<{ code: number | null; signal: string | null; stderr: string }>((done) => {
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    // close waits for the watchdog too: it holds the same stderr pipe.
    child.on('close', (code, signal) => done({ code, signal, stderr }));
  });
}

const BLOCK = (ms: number) =>
  `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});`;

describe('parseStartTime', () => {
  const tail = ['S', ...Array.from({ length: 18 }, (_, i) => String(i)), '98765', '0'].join(' ');
  test.each([
    ['a plain name', `12 (bun) ${tail}`, '98765'],
    ['a name with spaces and parentheses', `12 (a) b (c) ${tail}`, '98765'],
    ['an empty text', '', null],
    ['a truncated line', '12 (bun) S 1 2', null],
  ] as const)('%s', (_name, text, expected) => {
    expect(parseStartTime(text)).toBe(expected);
  });
});

describe('buildWatchdogCommand', () => {
  const command = buildWatchdogCommand({
    pid: 4321,
    startTime: '98765',
    dir: '/tmp/x y',
    reportAtSec: [60, 120],
    killAtSec: 180,
  });

  test('passes values as arguments, never inside the script text', () => {
    expect(command.file).toBe('/bin/sh');
    expect(command.args[0]).toBe('-c');
    expect(command.args.slice(2)).toEqual([
      'real-run-watchdog',
      '4321',
      '98765',
      '/tmp/x y',
      '180',
      '60 120',
      '0',
    ]);
    expect(command.args[1]).not.toContain('4321');
  });

  test('asks for the privileged probe only when told to', () => {
    const target = { pid: 1, startTime: '1', dir: '/tmp/x', reportAtSec: [1], killAtSec: 2 };
    expect(buildWatchdogCommand(target).args.at(-1)).toBe('0');
    expect(buildWatchdogCommand({ ...target, deep: true }).args.at(-1)).toBe('1');
  });

  test('checks the done file and the start time again right before the kill', () => {
    const script = command.args[1]!;
    const guard = script.indexOf('if [ ! -f "$dir/done" ] && [ "$(start_of "$pid")" = "$start" ]');
    expect(guard).toBeGreaterThan(-1);
    expect(script.indexOf('kill -9 "$pid"')).toBeGreaterThan(guard);
  });
});

describe('armWatchdog without a watcher', () => {
  test.each([
    ['another OS', 'win32', () => 'unused'],
    ['an unreadable stat file', 'linux', () => null],
  ] as const)('%s starts nothing and stays usable', (_name, platform, startTime) => {
    let spawned = 0;
    const watchdog = armWatchdog({
      platform,
      readStartTime: startTime,
      spawnWatcher: () => void spawned++,
    });
    watchdog.stage('after arm');
    watchdog.disarm();
    watchdog.disarm();
    expect(spawned).toBe(0);
  });

  test('a watcher that cannot start does not throw into the test', () => {
    const watchdog = armWatchdog({
      platform: 'linux',
      readStartTime: () => '1',
      spawnWatcher: () => {
        throw new Error('spawn failed');
      },
    });
    watchdog.disarm();
  });

  test('a stderr that cannot be written does not throw into the test', () => {
    let attempts = 0;
    const watchdog = armWatchdog({
      platform: 'linux',
      readStartTime: () => null,
      write: () => {
        attempts++;
        throw new Error('EAGAIN');
      },
    });
    watchdog.stage('after arm');
    watchdog.disarm();
    // Both the arm failure notice and the stage line went through it.
    expect(attempts).toBe(2);
  });

  test('removes its directory when the watcher cannot start', () => {
    let dir = '';
    armWatchdog({
      platform: 'linux',
      readStartTime: () => '1',
      spawnWatcher: (command) => {
        dir = command.args[5]!;
        dirs.push(dir);
        throw new Error('spawn failed');
      },
    });
    expect(dir).not.toBe('');
    expect(existsSync(dir)).toBe(false);
  });

  test('records stages and the done mark in its own directory', () => {
    let dir = '';
    const watchdog = armWatchdog({
      platform: 'linux',
      readStartTime: () => '1',
      spawnWatcher: (command) => void (dir = command.args[5]!),
    });
    dirs.push(dir);
    watchdog.stage('first');
    watchdog.stage('second');
    expect(readFileSync(join(dir, 'stage'), 'utf8')).toBe('first\nsecond\n');
    expect(existsSync(join(dir, 'done'))).toBe(false);
    watchdog.disarm();
    expect(existsSync(join(dir, 'done'))).toBe(true);
  });
});

describe('the real watcher', () => {
  onLinux(
    'samples the system calls of a spinning run when the deep probe is on',
    async () => {
      const result = await runScript([
        'const dog = armWatchdog({ reportAtSec: [1], killAtSec: 30, deep: true });',
        'const end = Date.now() + 15_000;',
        'const { statSync } = require("node:fs");',
        'while (Date.now() < end) statSync("/proc/self");',
        'dog.disarm();',
      ]);
      expect(result.stderr).toContain('[watchdog] mem VmSize');
      expect(result.stderr).toContain('[watchdog] io rchar');
      expect(result.stderr).toContain('[watchdog] fd ');
      expect(result.stderr).toContain('[watchdog] sample 10 syscall=');
      expect(result.stderr).toContain('[watchdog] deep probe done');
      // Once per run: the later reports stay short.
      expect(result.stderr.split('deep probe done')).toHaveLength(2);
    },
    40_000,
  );

  onLinux(
    'fails a run whose event loop is blocked and prints where it stopped',
    async () => {
      const result = await runScript([
        'const dog = armWatchdog({ reportAtSec: [1], killAtSec: 2, deep: false });',
        "dog.stage('about to block');",
        BLOCK(30_000),
      ]);
      expect(result.signal).toBe('SIGKILL');
      expect(result.stderr).toContain('[watchdog] 1s stage: about to block');
      expect(result.stderr).toContain('[watchdog] 2s stage: about to block');
      expect(result.stderr).toMatch(/\[watchdog\] proc pid=\d+ ppid=\d+ state=\S+ wchan=/);
      expect(result.stderr).toMatch(/\[watchdog\] thread tid=\d+ name=.+ state=\S+ wchan=/);
      // The watcher and its subshells would bury the report under its own script.
      expect(result.stderr).not.toContain('start_of');
    },
    20_000,
  );

  onLinux(
    'leaves a disarmed run alone',
    async () => {
      const result = await runScript([
        'const dog = armWatchdog({ reportAtSec: [], killAtSec: 2 });',
        'dog.disarm();',
        BLOCK(4_000),
      ]);
      expect(result).toMatchObject({ code: 0, signal: null });
      expect(result.stderr).not.toContain('[watchdog]');
    },
    20_000,
  );

  onLinux(
    'ends and removes its directory when the run exits without disarming',
    async () => {
      const dir = workDir();
      const target = spawn('/bin/sleep', ['1'], { stdio: 'ignore' });
      const command = buildWatchdogCommand({
        pid: target.pid!,
        startTime: parseStartTime(readFileSync(`/proc/${target.pid}/stat`, 'utf8'))!,
        dir,
        reportAtSec: [],
        // Far beyond this test's limit: only the vanished run can end the watcher.
        killAtSec: 60,
      });
      const watcher = spawn(command.file, command.args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      watcher.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      await new Promise((done) => watcher.on('close', done));
      expect(target.exitCode).toBe(0);
      expect(existsSync(dir)).toBe(false);
      expect(stderr).toBe('');
    },
    20_000,
  );

  onLinux(
    'does not kill a run that finishes while the last report is being printed',
    async () => {
      const dir = workDir();
      const target = spawn('/bin/sleep', ['6'], { stdio: 'ignore' });
      expect(spawnSync('mkfifo', [join(dir, 'stage')]).status).toBe(0);
      const command = buildWatchdogCommand({
        pid: target.pid!,
        startTime: parseStartTime(readFileSync(`/proc/${target.pid}/stat`, 'utf8'))!,
        dir,
        reportAtSec: [],
        killAtSec: 0,
      });
      const watcher = spawn(command.file, command.args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      watcher.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      // Opening the FIFO blocks until the report reads it, so `done` appears
      // after the loop check and before the kill.
      spawn('/bin/sh', ['-c', 'exec 3>"$1/stage"; : > "$1/done"; echo late >&3', 'w', dir]);
      await new Promise((done) => watcher.on('close', done));
      expect(stderr).toContain('0s stage: late');
      expect(stderr).not.toContain('SIGKILL');
      await new Promise((done) => target.on('close', done));
      expect(target.exitCode).toBe(0);
    },
    20_000,
  );

  onLinux(
    'does not kill a process whose start time differs (reused PID)',
    async () => {
      const target = spawn('/bin/sleep', ['6'], { stdio: 'ignore' });
      const command = buildWatchdogCommand({
        pid: target.pid!,
        startTime: 'not-the-start-time',
        dir: workDir(),
        reportAtSec: [],
        killAtSec: 0,
      });
      await new Promise((done) => spawn(command.file, command.args).on('close', done));
      expect(target.exitCode).toBeNull();
      expect(target.signalCode).toBeNull();
      await new Promise((done) => target.on('close', done));
      expect(target.exitCode).toBe(0);
    },
    20_000,
  );
});
