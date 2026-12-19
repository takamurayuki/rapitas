/**
 * windows-aux-job-binary
 *
 * Compiles windows-aux-job.cs into a launcher executable once per backend run and
 * hands out its path. Not responsible for launching it or for its job semantics.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCliUnavailableError } from './cli-errors';

/** Image name of the compiled launcher; safe-kill-targets must allow it. */
export const AUX_JOB_LAUNCHER_NAME = 'aux-job-launcher.exe';

const SOURCE = join(import.meta.dir, 'windows-aux-job.cs');

/** Toolchain and file access of the build; injectable for tests. */
export interface AuxJobBinaryDependencies {
  makeDirectory(): Promise<string>;
  execute(file: string, args: string[], options: object): Promise<unknown>;
  hash(path: string): Promise<string>;
}

/** The .NET Framework compiler that ships with Windows (what `Add-Type` uses too). */
function compilerPath(): string {
  const root = join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET');
  const wide = join(root, 'Framework64', 'v4.0.30319', 'csc.exe');
  return existsSync(wide) ? wide : join(root, 'Framework', 'v4.0.30319', 'csc.exe');
}

const ownDirectories: string[] = [];
const defaults: AuxJobBinaryDependencies = {
  // NOTE: always a fresh directory — an existing file is never trusted.
  async makeDirectory() {
    const directory = await mkdtemp(join(tmpdir(), 'rapitas-aux-bin-'));
    if (ownDirectories.push(directory) === 1) {
      process.once('exit', () => {
        for (const own of ownDirectories) {
          try {
            rmSync(own, { recursive: true, force: true });
          } catch {
            // A launcher still running holds its file; a few KB stay in the temp directory.
          }
        }
      });
    }
    return directory;
  },
  execute: (file, args, options) => promisify(execFile)(file, args, options),
  hash: async (path) =>
    createHash('sha256')
      .update(await readFile(path))
      .digest('hex'),
};

type Built = { path: string; digest: string };

/**
 * Create a launcher cache: one compile shared by all callers, verified before each use.
 *
 * @param deps - Toolchain and file access / コンパイラとファイル操作
 * @returns Object whose `resolve` yields the launcher path / ランチャーのパスを返すオブジェクト
 */
export function createAuxJobBinary(deps: AuxJobBinaryDependencies = defaults) {
  let current: Promise<Built> | undefined;

  async function build(): Promise<Built> {
    const path = join(await deps.makeDirectory(), AUX_JOB_LAUNCHER_NAME);
    await deps.execute(
      compilerPath(),
      ['/nologo', '/optimize+', '/target:exe', `/out:${path}`, SOURCE],
      { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 },
    );
    return { path, digest: await deps.hash(path) };
  }

  function shared(): Promise<Built> {
    if (current) return current;
    const pending = build();
    current = pending;
    // A failure is not remembered: the next call compiles again.
    pending.catch(() => {
      if (current === pending) current = undefined;
    });
    return pending;
  }

  return {
    /**
     * @returns Path of a launcher matching its compiled hash / 照合済みランチャーのパス
     * @throws {ClaudeCliUnavailableError} When it cannot be built or verified / 作成か照合に失敗した場合
     */
    async resolve(): Promise<string> {
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const pending = shared();
          const built = await pending;
          if ((await deps.hash(built.path).catch(() => null)) === built.digest) return built.path;
          // Only the caller that still sees this build discards it, so rebuilds do not stack.
          if (current === pending) current = undefined;
        }
        throw new Error('compiled launcher does not match its recorded hash');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // csc reports its diagnostics on stdout, which the exec error message omits.
        const output = (error as { stdout?: string }).stdout?.trim() ?? '';
        throw new ClaudeCliUnavailableError(
          `Auxiliary job launcher unavailable: ${message} ${output}`.trim(),
        );
      }
    },
  };
}

const shipped = createAuxJobBinary();

/** Path of this backend run's compiled launcher. */
export const resolveAuxJobBinary = (): Promise<string> => shipped.resolve();
