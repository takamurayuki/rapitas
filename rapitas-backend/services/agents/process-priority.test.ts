/**
 * process-priority.test
 *
 * Run this file on its own: bun's mock.module is process-global and this
 * file replaces the logger and child_process.
 */
import { describe, test, expect, mock, beforeEach, afterAll } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'child_process';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const spawnCalls: Array<{ command: string; args: string[] }> = [];
// Mirror EVERY export process-priority imports. 4b91cad9 added
// execFileLowPriority, so the module now imports execFile too — leaving it out
// here made the named import fail to resolve and this whole file error out
// ("Export named 'execFile' not found"), which only showed up on CI because the
// sibling exec-file suite mocks it and bun's mock.module registry is
// process-global, so running the two together locally hid it.
mock.module('child_process', () => ({
  spawn: (command: string, args: string[]) => {
    spawnCalls.push({ command, args });
    return { pid: 777, once: () => {} };
  },
  execFile: (
    _file: string,
    _args: string[],
    _opts: unknown,
    cb?: (err: Error | null, stdout: string, stderr: string) => void,
  ) => {
    cb?.(null, '', '');
    return { pid: 778, once: () => {} };
  },
}));

const {
  lowerProcessPriority,
  spawnLowPriority,
  spawnLowPriorityUntracked,
  buildLowPriorityLaunch,
  countActiveHelperChildren,
  isLowPriorityEnabled,
  LOW_PRIORITY,
} = await import('./process-priority');

beforeEach(() => {
  delete process.env.RAPITAS_AGENT_QUIET;
  delete process.env.RAPITAS_VERIFY_QUIET;
  spawnCalls.length = 0;
});
afterAll(() => {
  delete process.env.RAPITAS_AGENT_QUIET;
  delete process.env.RAPITAS_VERIFY_QUIET;
});

describe('lowerProcessPriority', () => {
  test('pid があれば BELOW_NORMAL を適用', () => {
    const calls: Array<[number, number]> = [];
    expect(lowerProcessPriority(42, 'RAPITAS_AGENT_QUIET', (p, n) => void calls.push([p, n]))).toBe(
      true,
    );
    expect(calls).toEqual([[42, LOW_PRIORITY]]);
  });

  test('pid 無し・OS 拒否・フラグ off は false で例外にしない', () => {
    expect(lowerProcessPriority(undefined, 'RAPITAS_AGENT_QUIET', () => {})).toBe(false);
    expect(
      lowerProcessPriority(1, 'RAPITAS_AGENT_QUIET', () => {
        throw new Error('EPERM');
      }),
    ).toBe(false);
    process.env.RAPITAS_VERIFY_QUIET = 'off';
    expect(isLowPriorityEnabled('RAPITAS_VERIFY_QUIET')).toBe(false);
    expect(isLowPriorityEnabled('RAPITAS_AGENT_QUIET')).toBe(true); // families are independent
    expect(lowerProcessPriority(1, 'RAPITAS_VERIFY_QUIET', () => {})).toBe(false);
  });
});

function fakeChild(pid?: number): ChildProcess {
  return Object.assign(new EventEmitter(), { pid }) as unknown as ChildProcess;
}

const fakeSpawn = () =>
  mock((_file: string, _args: string[], _options: SpawnOptions) => fakeChild(4242));

describe('共通ランチャー', () => {
  test('Windows の直接起動は引数を保ち、戻る前に setPriority(child.pid) を1回呼ぶ', () => {
    const calls: unknown[] = [];
    const proc = fakeChild(4242);
    const spawn = mock((_file: string, _args: string[], _options: SpawnOptions) => {
      calls.push('spawn');
      return proc;
    });
    const options = { windowsHide: true };
    expect(
      spawnLowPriorityUntracked('node', ['a.js'], options, 'RAPITAS_AGENT_QUIET', {
        platform: 'win32',
        spawn,
        setPriority: (pid, priority) => calls.push([pid, priority]),
      }),
    ).toBe(proc);
    expect(spawn).toHaveBeenCalledWith('node', ['a.js'], options);
    expect(calls).toEqual(['spawn', [4242, LOW_PRIORITY]]);
  });

  test('Windows のシェル起動は書き換えて args を空にし、setPriority を呼ばない', () => {
    const spawn = fakeSpawn();
    const setPriority = mock(() => {});
    const options = { shell: true };
    spawnLowPriorityUntracked('claude', ['--print'], options, 'RAPITAS_AGENT_QUIET', {
      platform: 'win32',
      spawn,
      setPriority,
    });
    const [file, args, passed] = spawn.mock.calls[0]!;
    expect(file).toStartWith('start "" /b /wait /belownormal ');
    expect(file).toContain('^"claude --print^"');
    expect(args).toEqual([]);
    expect(passed).toBe(options);
    expect(setPriority).not.toHaveBeenCalled();
  });

  test('start で包めない形状と文字列 shell は中継を起動し、後から降格しない', () => {
    const spawn = fakeSpawn();
    const setPriority = mock(() => {});
    const deps = { platform: 'win32' as const, spawn, setPriority };
    for (const [command, shell] of [
      ['echo a\necho b', true],
      ['ver', 'pwsh'],
    ] as const) {
      spawnLowPriorityUntracked(command, [], { shell }, 'RAPITAS_VERIFY_QUIET', deps);
    }
    for (const [file, args, options] of spawn.mock.calls) {
      expect(file).toBe(process.execPath);
      expect(args.slice(0, 2)).toEqual(['--no-env-file', '-e']);
      expect(options.shell).toBe(false);
    }
    expect(setPriority).not.toHaveBeenCalled();
  });

  test('NODE_ENV=test で platform 未指定なら argv も優先度も変えない', () => {
    const setPriority = mock(() => {});
    const child = spawnLowPriorityUntracked(
      'claude',
      ['--print'],
      { shell: true },
      'RAPITAS_AGENT_QUIET',
      { setPriority },
    );
    expect(spawnCalls).toEqual([{ command: 'claude', args: ['--print'] }]);
    expect(child.pid).toBe(777);
    expect(setPriority).not.toHaveBeenCalled();
  });

  test('起動失敗と PID がない場合は優先度を設定しない', () => {
    const setPriority = mock(() => {});
    const deps = { platform: 'win32' as const, setPriority };
    expect(() =>
      spawnLowPriority('claude', [], {}, 'RAPITAS_AGENT_QUIET', {
        ...deps,
        spawn: () => {
          throw new Error('ENOENT');
        },
      }),
    ).toThrow('ENOENT');
    spawnLowPriority('claude', [], {}, 'RAPITAS_AGENT_QUIET', {
      ...deps,
      spawn: () => fakeChild(),
    });
    expect(setPriority).not.toHaveBeenCalled();
  });

  test('Windows の優先度設定が失敗しても起動結果を返す', () => {
    const proc = fakeChild(555);
    expect(
      spawnLowPriorityUntracked('node', [], {}, 'RAPITAS_VERIFY_QUIET', {
        platform: 'win32',
        spawn: () => proc,
        setPriority: () => {
          throw new Error('EPERM');
        },
      }),
    ).toBe(proc);
  });

  test('無効値ではシェルと引数を維持し優先度を設定しない', () => {
    const setPriority = mock(() => {});
    const spawn = fakeSpawn();
    const options = { shell: true };
    for (const value of ['off', '0', 'false']) {
      process.env.RAPITAS_VERIFY_QUIET = value;
      spawnLowPriorityUntracked('node', ['-v'], options, 'RAPITAS_VERIFY_QUIET', {
        platform: 'win32',
        spawn,
        setPriority,
      });
    }
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn).toHaveBeenCalledWith('node', ['-v'], options);
    expect(setPriority).not.toHaveBeenCalled();
  });

  test('追跡は対象の子の exit と error で解除し、非追跡起動を数えない', () => {
    const first = fakeChild(501);
    const second = fakeChild(502);
    const untracked = fakeChild(503);
    const options = { platform: 'win32' as const, setPriority: () => {} };
    const initial = countActiveHelperChildren();
    spawnLowPriority('claude', [], {}, 'RAPITAS_AGENT_QUIET', { ...options, spawn: () => first });
    spawnLowPriority('codex', [], {}, 'RAPITAS_AGENT_QUIET', { ...options, spawn: () => second });
    spawnLowPriorityUntracked('app', [], {}, 'RAPITAS_VERIFY_QUIET', {
      ...options,
      spawn: () => untracked,
    });
    expect(countActiveHelperChildren()).toBe(initial + 2);
    first.emit('exit', 0);
    expect(countActiveHelperChildren()).toBe(initial + 1);
    second.emit('error', new Error('エラー'));
    expect(countActiveHelperChildren()).toBe(initial);
  });

  test('POSIX の既定シェル、カスタムシェル、直接実行に nice を一度だけ渡す', () => {
    const spawn = fakeSpawn();
    const setPriority = mock(() => {});
    const deps = { platform: 'linux' as const, spawn, setPriority };
    spawnLowPriority('claude --print', [], { shell: true, cwd: '/w' }, 'RAPITAS_AGENT_QUIET', deps);
    spawnLowPriorityUntracked(
      'bun run dev',
      [],
      { shell: '/bin/zsh' },
      'RAPITAS_VERIFY_QUIET',
      deps,
    );
    spawnLowPriorityUntracked('node', ['a b.js'], {}, 'RAPITAS_VERIFY_QUIET', deps);
    expect(spawn.mock.calls).toEqual([
      ['nice', ['-n', '10', '/bin/sh', '-c', 'claude --print'], { cwd: '/w' }],
      ['nice', ['-n', '10', '/bin/zsh', '-c', 'bun run dev'], {}],
      ['nice', ['-n', '10', 'node', 'a b.js'], {}],
    ]);
    expect(setPriority).not.toHaveBeenCalled();
  });

  test('POSIX のシェルと孫は親の nice 0 または5に10を一度だけ足した値を使う', () => {
    const actual: number[][] = [];
    for (const inherited of [0, 5]) {
      for (const parentRunsFirst of [true, false]) {
        let childNice = inherited;
        let grandchildNice = inherited;
        let runNice: () => void = () => {};
        const setPriority = mock((_pid: number, value: number) => {
          childNice = value;
        });
        const deps = {
          platform: 'linux' as const,
          setPriority,
          spawn: (_file: string, args: string[]) => {
            runNice = () => {
              childNice = Math.min(19, childNice + Number(args[1]));
              grandchildNice = childNice;
            };
            if (!parentRunsFirst) runNice();
            return fakeChild(4242);
          },
        };
        spawnLowPriorityUntracked('bun run dev', [], { shell: true }, 'RAPITAS_VERIFY_QUIET', deps);
        if (parentRunsFirst) runNice();
        actual.push([childNice, grandchildNice, setPriority.mock.calls.length]);
      }
    }
    expect(actual).toEqual([
      [10, 10, 0],
      [10, 10, 0],
      [15, 15, 0],
      [15, 15, 0],
    ]);
  });

  test('Windows はシェル起動だけを置き換え、直接起動の引数は保つ', () => {
    for (const options of [{}, { shell: false }]) {
      expect(buildLowPriorityLaunch('a', ['b'], options, 'win32')).toEqual({
        file: 'a',
        args: ['b'],
        options,
      });
    }
    expect(buildLowPriorityLaunch('a', ['b'], { shell: true }, 'win32').args).toEqual([]);
    expect(LOW_PRIORITY).toBe(10);
  });
});
