/**
 * windows-aux-job-binary.test
 *
 * The auxiliary job launcher is compiled once per backend run and started
 * directly, so a call no longer starts PowerShell and recompiles the C# (task
 * 2066). Fake-toolchain tests run everywhere; the real compiler runs on Windows.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  createAuxJobBinary,
  AUX_JOB_LAUNCHER_NAME,
  resolveAuxJobBinary,
} from './windows-aux-job-binary';
import { requestWindowsAuxJobStop } from './windows-aux-job';
import { createWindowsAuxExecutionManager } from './windows-aux-execution';
import { createOwnershipRegistry } from './aux-cli-ownership';
import { prepareAuxCli } from './aux-cli-launch';
import { ClaudeCliUnavailableError } from './cli-errors';

const windows = process.platform === 'win32';
const run = promisify(execFile);
const temporary: string[] = [];
const scratch = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rapitas-aux-bin-test-'));
  temporary.push(directory);
  return directory;
};
afterAll(async () => {
  for (const directory of temporary) await rm(directory, { recursive: true, force: true });
});

/** In-memory compiler and file system. */
function toolchain(base = 'base') {
  const files = new Map<string, string>();
  const compiles: string[][] = [];
  const state = { directories: 0, fail: false, corrupt: false, reads: 0 };
  const binary = createAuxJobBinary({
    makeDirectory: async () => join(base, `dir-${++state.directories}`),
    execute: async (_file, args) => {
      compiles.push(args);
      if (state.fail) throw new Error('csc exploded');
      files.set(args.find((a) => a.startsWith('/out:'))!.slice(5), 'built');
    },
    hash: async (path) => {
      const content = files.get(path);
      if (content === undefined) throw new Error('ENOENT');
      // A file that reads differently every time never matches its recorded hash.
      return state.corrupt ? `${content}-${++state.reads}` : content;
    },
  });
  return { binary, files, compiles, state };
}

async function managerWith(binary: ReturnType<typeof createAuxJobBinary>, directory: string) {
  const registry = createOwnershipRegistry(join(directory, 'registry.json'));
  const manager = createWindowsAuxExecutionManager(registry, {
    launcher: () => binary.resolve(),
    observe: async (pid) => ({
      kind: 'present',
      identity: { pid, birth: 'windows:1000', pgid: null },
    }),
    stopJob: async () => {},
    inspect: async (record) => ({
      fullyEnumerated: true,
      scopeEmpty: true,
      observations: record.root ? [{ expected: record.root, actual: { kind: 'absent' } }] : [],
    }),
  });
  return { registry, manager };
}

describe('compiled launcher cache', () => {
  test('concurrent resolves compile once', async () => {
    const { binary, compiles } = toolchain();
    const paths = await Promise.all([binary.resolve(), binary.resolve(), binary.resolve()]);
    expect(compiles).toHaveLength(1);
    expect(new Set(paths).size).toBe(1);
    expect(paths[0].endsWith(AUX_JOB_LAUNCHER_NAME)).toBe(true);
  });

  test('three launches compile once and never start powershell', async () => {
    const { binary, compiles } = toolchain();
    const { manager } = await managerWith(binary, await scratch());
    const commands: string[] = [];
    for (let i = 0; i < 3; i++) {
      const launch = await manager.reserve('fixture', 'C:\\work', {});
      commands.push(launch.command);
      expect(launch.args).toEqual([]);
      await launch.attach({ pid: 42, exitCode: 0, signalCode: null } as ChildProcess);
      await launch.finish();
    }
    expect(compiles).toHaveLength(1);
    for (const command of commands) {
      expect(command.toLowerCase()).not.toContain('powershell');
      expect(command.endsWith(AUX_JOB_LAUNCHER_NAME)).toBe(true);
    }
  });

  test('compile passes non-ASCII paths as single arguments', async () => {
    const base = join('C:\\Temp dir', '日本語 フォルダ');
    const { binary, compiles } = toolchain(base);
    const path = await binary.resolve();
    expect(path).toBe(join(base, 'dir-1', AUX_JOB_LAUNCHER_NAME));
    expect(compiles[0]).toContain(`/out:${path}`);
    expect(compiles[0].at(-1)!.endsWith('windows-aux-job.cs')).toBe(true);
  });

  test('a failed compile is not remembered and records no intent', async () => {
    const { binary, compiles, state } = toolchain();
    const { manager, registry } = await managerWith(binary, await scratch());
    state.fail = true;
    const error = await manager.reserve('fixture', 'C:\\work', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClaudeCliUnavailableError);
    expect((error as Error).message).toContain('csc exploded');
    expect(await registry.snapshot()).toEqual([]);
    state.fail = false;
    await manager.reserve('fixture', 'C:\\work', {});
    expect(compiles).toHaveLength(2);
    expect(await registry.snapshot()).toHaveLength(1);
  });

  test('a modified or missing binary is rebuilt in a new directory', async () => {
    const { binary, files, compiles } = toolchain();
    const first = await binary.resolve();
    files.set(first, 'tampered');
    const second = await binary.resolve();
    files.delete(second);
    const third = await binary.resolve();
    expect(new Set([first, second, third]).size).toBe(3);
    expect(compiles).toHaveLength(3);
  });

  test('concurrent mismatches rebuild once', async () => {
    const { binary, files, compiles } = toolchain();
    files.set(await binary.resolve(), 'tampered');
    const [a, b, c] = await Promise.all([binary.resolve(), binary.resolve(), binary.resolve()]);
    expect([b, c]).toEqual([a, a]);
    expect(compiles).toHaveLength(2);
  });

  test('a binary that never verifies is not launched', async () => {
    const { binary, compiles, state } = toolchain();
    state.corrupt = true;
    await expect(binary.resolve()).rejects.toBeInstanceOf(ClaudeCliUnavailableError);
    expect(compiles).toHaveLength(2);
  });
});

describe('stop request', () => {
  const stopIo = (platform: NodeJS.Platform, failing: string[] = []) => {
    const calls: Array<{ file: string; args: string[] }> = [];
    return {
      calls,
      io: {
        platform,
        launcher: async () => 'C:\\bin\\aux-job-launcher.exe',
        execute: async (file: string, args: string[]) => {
          calls.push({ file, args });
          if (failing.some((name) => file.endsWith(name))) throw new Error(`${file} failed`);
        },
      },
    };
  };

  test('stop request is rejected off Windows', async () => {
    const { io, calls } = stopIo('linux');
    await expect(requestWindowsAuxJobStop(randomUUID(), io)).rejects.toThrow('Invalid Windows');
    expect(calls).toEqual([]);
  });

  test('stop request from the launch manager runs the binary', async () => {
    const { io, calls } = stopIo('win32');
    const registry = createOwnershipRegistry(join(await scratch(), 'registry.json'));
    const manager = createWindowsAuxExecutionManager(registry, {
      launcher: io.launcher,
      observe: async () => ({ kind: 'absent' }),
      stopJob: (token) => requestWindowsAuxJobStop(token, io),
      inspect: async () => ({ fullyEnumerated: true, scopeEmpty: true, observations: [] }),
    });
    const launch = await manager.reserve('fixture', 'C:\\work', {});
    await launch.stop().catch(() => {});
    expect(calls).toEqual([
      { file: 'C:\\bin\\aux-job-launcher.exe', args: ['stop', launch.token] },
    ]);
  });

  test('stop falls back to powershell when the binary fails', async () => {
    const { io, calls } = stopIo('win32', ['aux-job-launcher.exe']);
    await requestWindowsAuxJobStop(randomUUID(), io);
    expect(calls.map((c) => c.file)).toEqual(['C:\\bin\\aux-job-launcher.exe', 'powershell.exe']);
    const both = stopIo('win32', ['aux-job-launcher.exe', 'powershell.exe']);
    await expect(requestWindowsAuxJobStop(randomUUID(), both.io)).rejects.toThrow('powershell');
  });

  test('stop falls back to powershell when the compile fails', async () => {
    const { io, calls } = stopIo('win32');
    io.launcher = async () => {
      throw new Error('no compiler');
    };
    await requestWindowsAuxJobStop(randomUUID(), io);
    expect(calls.map((c) => c.file)).toEqual(['powershell.exe']);
  });
});

describe.skipIf(!windows)('real compiled launcher (Windows)', () => {
  const cmd = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
  const cleanEnv = () => {
    const env = { ...process.env };
    delete env.RAPITAS_AUX_JOB_TOKEN;
    delete env.RAPITAS_AUX_JOB_COMMAND;
    delete env.RAPITAS_AUX_JOB_DIRECTORY;
    delete env.RAPITAS_AUX_AI_CLI_TIMEOUT_MS;
    return env;
  };
  const launchEnv = (command: string, directory: string) => ({
    ...cleanEnv(),
    RAPITAS_AUX_JOB_TOKEN: randomUUID(),
    RAPITAS_AUX_JOB_COMMAND: `"${cmd}" /d /s /c "${command}"`,
    RAPITAS_AUX_JOB_DIRECTORY: directory,
  });
  const launch = async (env: NodeJS.ProcessEnv, args: string[] = []) =>
    run(await resolveAuxJobBinary(), args, { env, windowsHide: true }).then(
      () => ({ code: 0 as unknown, stderr: '' }),
      (error: { code: unknown; stderr: string }) => ({ code: error.code, stderr: error.stderr }),
    );

  test('compiled launcher rejects missing launch metadata', async () => {
    const directory = await scratch();
    const marker = join(directory, 'started');
    for (const missing of [
      'RAPITAS_AUX_JOB_TOKEN',
      'RAPITAS_AUX_JOB_COMMAND',
      'RAPITAS_AUX_JOB_DIRECTORY',
    ]) {
      const env: NodeJS.ProcessEnv = launchEnv(`echo x> ${marker}`, directory);
      delete env[missing];
      const result = await launch(env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('Auxiliary job launcher failed:');
    }
    for (const args of [['stop'], ['stop', 'not-a-guid'], ['unknown']]) {
      const result = await launch(cleanEnv(), args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('Auxiliary job launcher failed:');
    }
    expect(existsSync(marker)).toBe(false);
    expect((await launch(cleanEnv(), ['stop', randomUUID()])).code).toBe(0);
  }, 40000);

  test('compiled launcher uses the default deadline for an empty value', async () => {
    const directory = await scratch();
    // Launch metadata must not reach the CLI: it exits 3 if the token is visible.
    const env = launchEnv('if defined RAPITAS_AUX_JOB_TOKEN (exit 3) else (exit 7)', directory);
    expect((await launch(env)).code).toBe(7);
    const empty = { ...launchEnv('exit 7', directory), RAPITAS_AUX_AI_CLI_TIMEOUT_MS: '' };
    expect((await launch(empty)).code).toBe(7);
  }, 40000);

  test('prepared Windows launch starts the compiled binary', async () => {
    const directory = await scratch();
    const prior = process.env.RAPITAS_DATA_DIR;
    process.env.RAPITAS_DATA_DIR = directory;
    let child: ChildProcess | undefined;
    try {
      const prepared = await prepareAuxCli(
        'ping -n 3 127.0.0.1 >nul & exit 7',
        directory,
        cleanEnv(),
      );
      expect(prepared.command.endsWith(AUX_JOB_LAUNCHER_NAME)).toBe(true);
      child = spawn(prepared.command, prepared.args, prepared.options);
      const attached = prepared.attach(child);
      const closed = new Promise<number | null>((resolve, reject) => {
        child!.once('close', resolve);
        child!.once('error', reject);
      });
      await attached;
      expect(await closed).toBe(7);
      await prepared.finish();
    } finally {
      if (child && child.exitCode === null) child.kill();
      if (prior === undefined) delete process.env.RAPITAS_DATA_DIR;
      else process.env.RAPITAS_DATA_DIR = prior;
    }
  }, 40000);

  test('the source still loads as a library for the PowerShell fallback', async () => {
    await requestWindowsAuxJobStop(randomUUID(), {
      platform: 'win32',
      launcher: async () => {
        throw new Error('force the fallback');
      },
      execute: async (file, args, options) => run(file, args, options),
    });
  }, 40000);
});
