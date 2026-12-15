/**
 * scaffold-check-exec
 *
 * Runs one command for the scaffold check: argument-array spawn without a shell, a restricted
 * environment, captured output and a tree kill on timeout. It does not decide which commands
 * run (scaffold-check-runner does).
 */
import { type ChildProcess, type SpawnOptions } from 'child_process';
import { killProcessTree } from '../agents/verification/verify-command-runner';
import { spawnLowPriority } from '../agents/process-priority';

/** A command as an argument array. Never joined into a shell string. / 引数配列のコマンド */
export interface CommandSpec {
  file: string;
  args: string[];
  /**
   * Extra child environment layered over the allowlisted env. Fixed constants only, never
   * user or model input. / 許可リスト env に重ねる固定値の追加 env
   */
  extraEnv?: Readonly<Record<string, string>>;
}

/** Outcome of one command. */
export interface ExecResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

/** Options for one command. */
export interface ExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

/** Environment variables the child may see. DB URLs and API keys are deliberately absent. */
const ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
];

/**
 * Builds the child environment from an allowlist.
 *
 * @param source - Environment to copy from / コピー元
 * @returns Allowlisted variables plus CI=1 / 許可リストの変数と CI=1
 */
export function buildChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CI: '1' };
  for (const key of ENV_ALLOWLIST) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

/**
 * Default spawn. It goes through spawnLowPriority because that is where the spawn identity is
 * recorded; killProcessTree cannot resolve the descendants of a child without one, so a bare
 * `spawn` would leave the install tree running after a timeout.
 */
function spawnTracked(file: string, args: string[], opts: SpawnOptions): ChildProcess {
  return spawnLowPriority(file, args, opts, 'RAPITAS_VERIFY_QUIET');
}

/**
 * Wraps a command for the platform. Windows package managers are `.cmd` shims that cannot be
 * spawned directly without a shell, so they go through `cmd.exe /d /c` (still an argument array).
 *
 * @param spec - Command / コマンド
 * @param platform - Platform name / プラットフォーム
 * @returns Command to hand to spawn / spawn に渡すコマンド
 */
export function toSpawnCommand(
  spec: CommandSpec,
  platform: string = process.platform,
): CommandSpec {
  if (platform !== 'win32') return spec;
  return { file: 'cmd.exe', args: ['/d', '/c', spec.file, ...spec.args] };
}

/** Spawn and kill functions the default executor uses, injectable for tests. */
export interface DefaultExecDeps {
  spawnFn?: (file: string, args: string[], opts: SpawnOptions) => ChildProcess;
  killTree?: (child: ChildProcess) => void;
  platform?: string;
}

/**
 * Default executor: argument-array spawn, no shell, output captured, tree-killed on timeout.
 *
 * @param spec - Command / コマンド
 * @param opts - cwd, env and time limit / 実行条件
 * @param deps - Injected spawn/kill for tests / テスト用の差し替え
 * @returns Exit code, combined output and whether it timed out / 結果
 */
export function defaultExec(
  spec: CommandSpec,
  opts: ExecOptions,
  deps: DefaultExecDeps = {},
): Promise<ExecResult> {
  const { spawnFn = spawnTracked, killTree = killProcessTree, platform = process.platform } = deps;
  const cmd = toSpawnCommand(spec, platform);
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : exitCode, output, timedOut });
    };
    let child: ChildProcess;
    try {
      child = spawnFn(cmd.file, cmd.args, {
        cwd: opts.cwd,
        env: spec.extraEnv ? { ...opts.env, ...spec.extraEnv } : opts.env,
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      resolve({ exitCode: null, output: String(err), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // NOTE: do not wait for 'close' — a killed tree may never emit it; the verdict is final.
      finish(124);
    }, opts.timeoutMs);
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', (err) => {
      output += String(err);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}
