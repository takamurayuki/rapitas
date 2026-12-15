/**
 * scaffold-check-exec.test
 *
 * Pins how one command is started and stopped. The spawn contract that matters most: the
 * default spawn must be the one that records the spawn identity, or a timeout cannot stop the
 * descendants of the install.
 */
import { describe, expect, test, mock } from 'bun:test';
import { EventEmitter } from 'events';
import type { ChildProcess, SpawnOptions } from 'child_process';

const trackedSpawns: Array<{ file: string; args: string[]; flag: unknown }> = [];
const realPriority = await import('../agents/process-priority');
mock.module('../agents/process-priority', () => ({
  ...realPriority,
  spawnLowPriority: (file: string, args: string[], _opts: SpawnOptions, flag: unknown) => {
    trackedSpawns.push({ file, args, flag });
    return fakeChild();
  },
}));
const { buildChildEnv, defaultExec, toSpawnCommand } = await import('./scaffold-check-exec');

function fakeChild(): ChildProcess {
  const c = new EventEmitter() as ChildProcess;
  Object.assign(c, { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1 });
  return c;
}

describe('toSpawnCommand / defaultExec', () => {
  test('子プロセスの env は許可リストだけで DB 接続情報を含まない', () => {
    const env = buildChildEnv({
      PATH: '/bin',
      DATABASE_URL: 'postgres://secret',
      ANTHROPIC_API_KEY: 'sk-x',
    });
    expect(env).toEqual({ CI: '1', PATH: '/bin' });
  });

  test('win32 では cmd.exe 経由の引数配列になる', () => {
    expect(toSpawnCommand({ file: 'bun', args: ['install', '--ignore-scripts'] }, 'win32')).toEqual(
      {
        file: 'cmd.exe',
        args: ['/d', '/c', 'bun', 'install', '--ignore-scripts'],
      },
    );
    const spec = { file: 'bun', args: ['run', 'x'] };
    expect(toSpawnCommand(spec, 'linux')).toBe(spec);
  });

  test('上限時間を超えたら killTree が呼ばれ timedOut になる', async () => {
    const child = fakeChild();
    let killed = 0;
    const res = await defaultExec(
      { file: 'bun', args: ['run', 'build'] },
      { cwd: '.', env: {}, timeoutMs: 20 },
      { spawnFn: () => child, killTree: () => void killed++, platform: 'linux' },
    );
    expect(killed).toBe(1);
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
  });

  test('shell:false の引数配列で spawn し出力を集める', async () => {
    const child = fakeChild();
    let seen: { file: string; args: string[]; shell: unknown } | undefined;
    const p = defaultExec(
      { file: 'bun', args: ['install'] },
      { cwd: '.', env: {}, timeoutMs: 5000 },
      {
        spawnFn: (file, args, opts) => {
          seen = { file, args, shell: opts.shell };
          return child;
        },
        platform: 'linux',
      },
    );
    child.stdout?.emit('data', Buffer.from('hello'));
    child.emit('close', 0);
    const res = await p;
    expect(seen).toEqual({ file: 'bun', args: ['install'], shell: false });
    expect(res).toEqual({ exitCode: 0, output: 'hello', timedOut: false });
  });

  test('既定の spawn は identity を記録する spawnLowPriority を通る（停止契約）', async () => {
    trackedSpawns.length = 0;
    const p = defaultExec(
      { file: 'bun', args: ['install', '--ignore-scripts'] },
      { cwd: '.', env: {}, timeoutMs: 5000 },
      { platform: 'linux' },
    );
    expect(trackedSpawns).toEqual([
      { file: 'bun', args: ['install', '--ignore-scripts'], flag: 'RAPITAS_VERIFY_QUIET' },
    ]);
    expect(p).toBeInstanceOf(Promise);
  });

  test('spawn が同期的に投げたら exitCode null で戻る', async () => {
    const res = await defaultExec(
      { file: 'bun', args: [] },
      { cwd: '.', env: {}, timeoutMs: 5000 },
      {
        spawnFn: () => {
          throw new Error('EACCES');
        },
        platform: 'linux',
      },
    );
    expect(res.exitCode).toBeNull();
    expect(res.output).toContain('EACCES');
  });

  test('extraEnv は許可リスト env に重ねて子プロセスへ渡される', async () => {
    const child = fakeChild();
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const p = defaultExec(
      { file: 'yarn', args: ['install'], extraEnv: { YARN_ENABLE_SCRIPTS: 'false' } },
      { cwd: '.', env: { CI: '1', PATH: '/bin' }, timeoutMs: 5000 },
      {
        spawnFn: (_f, _a, opts) => {
          seenEnv = opts.env;
          return child;
        },
        platform: 'linux',
      },
    );
    child.emit('close', 0);
    await p;
    expect(seenEnv).toEqual({ CI: '1', PATH: '/bin', YARN_ENABLE_SCRIPTS: 'false' });
  });

  test('extraEnv 未指定のとき env は許可リストだけで DB 接続情報を含まない', async () => {
    const child = fakeChild();
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const env = buildChildEnv({
      PATH: '/bin',
      DATABASE_URL: 'postgres://x',
      ANTHROPIC_API_KEY: 'k',
    });
    const p = defaultExec(
      { file: 'bun', args: ['install'] },
      { cwd: '.', env, timeoutMs: 5000 },
      {
        spawnFn: (_f, _a, opts) => {
          seenEnv = opts.env;
          return child;
        },
        platform: 'linux',
      },
    );
    child.emit('close', 0);
    await p;
    expect(seenEnv).toEqual({ CI: '1', PATH: '/bin' });
  });

  test('extraEnv と win32 の cmd.exe 包みを併用しても env は子へ渡り args は配列のまま', async () => {
    const child = fakeChild();
    let seen: { file: string; args: string[]; env: NodeJS.ProcessEnv | undefined } | undefined;
    const p = defaultExec(
      { file: 'yarn', args: ['install'], extraEnv: { YARN_ENABLE_SCRIPTS: 'false' } },
      { cwd: '.', env: { CI: '1' }, timeoutMs: 5000 },
      {
        spawnFn: (file, args, opts) => {
          seen = { file, args, env: opts.env };
          return child;
        },
        platform: 'win32',
      },
    );
    child.emit('close', 0);
    await p;
    expect(seen).toEqual({
      file: 'cmd.exe',
      args: ['/d', '/c', 'yarn', 'install'],
      env: { CI: '1', YARN_ENABLE_SCRIPTS: 'false' },
    });
  });
});
