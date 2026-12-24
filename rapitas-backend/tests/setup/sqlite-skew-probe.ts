/**
 * sqlite-skew-probe
 *
 * Runs a probe script that builds its own temporary SQLite database. `bun run`
 * ignores bunfig's [test].preload, so the skew preload is passed explicitly and
 * its lines are forwarded to the parent test's output.
 */
import { join } from 'node:path';
import { SKEW_PREFIX } from './sqlite-schema-skew';

/** How to start the probe. */
export interface ProbeOptions {
  /** Probe script / 実行するスクリプト */
  script: string;
  /** Script arguments / 引数 */
  args?: string[];
  /** Working directory / 実行ディレクトリ */
  cwd: string;
  /** Variables added to the child's environment / 子プロセスに足す環境変数 */
  env?: Record<string, string>;
  /** Overrides the checkout's skew preload (tests) / preload の差し替え */
  preload?: string;
  /** Receives each skew line / ずれの行の出力先 */
  forward?: (line: string) => void;
}

/**
 * Spawn the probe with the skew preload and wait for it.
 *
 * @param options - Script and where to run it / 起動の指定
 * @returns Exit code and captured output / 終了コードと出力
 */
export async function runSqliteProbe(
  options: ProbeOptions,
): Promise<{ out: string; err: string; code: number }> {
  const {
    preload = join(import.meta.dir, 'sqlite-schema-skew-preload.ts'),
    forward = (line: string) => process.stderr.write(`${line}\n`),
  } = options;
  const child = Bun.spawn(
    [process.execPath, 'run', '--preload', preload, options.script, ...(options.args ?? [])],
    { cwd: options.cwd, env: { ...process.env, ...options.env }, stdout: 'pipe', stderr: 'pipe' },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  for (const line of err.split(/\r?\n/)) {
    if (line.startsWith(SKEW_PREFIX)) forward(line);
  }
  return { out, err, code };
}
