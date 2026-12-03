/**
 * isolated-env
 *
 * The pure pieces of the isolated diagnostic backend: the child's environment
 * (built from an allow-list, never inherited), the port guard, the pid check
 * on a profile response, the 10-second CPU line format and the self-exit
 * timer. Not responsible for spawning or measuring — see
 * profile-isolated-run.ts and isolated-backend-child.ts.
 */

/** Ports of the live app; the isolated backend must never take them. */
export const LIVE_PORTS = new Set([3000, 3001]);

/** Default port of the isolated backend. */
export const DEFAULT_ISOLATED_PORT = 3917;

/**
 * OS variables a process needs to start on Windows / POSIX. Everything else —
 * DATABASE_URL, RAPITAS_*, tokens — is dropped so the child cannot reach the
 * live database, data dir or GitHub.
 */
const OS_BASICS = [
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'COMSPEC',
  'ComSpec',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
];

/**
 * Throw unless `port` is a valid TCP port that is not a live one.
 *
 * @param port - Candidate port / 候補のポート
 * @throws {Error} For 3000/3001 or an invalid number / 稼働中のポートか不正な値
 */
export function assertUsablePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${port}`);
  if (LIVE_PORTS.has(port)) throw new Error(`port ${port} belongs to the live app; refusing`);
}

/**
 * Build the child's environment from an allow-list.
 *
 * @param opts - Parent env, temp root, port and TTL / 親の環境・一時フォルダ・ポート・TTL
 * @returns The child's environment / 子プロセスの環境変数
 * @throws {Error} When the port is a live one / 稼働中のポートのとき
 */
export function buildIsolatedEnv(opts: {
  parentEnv: Record<string, string | undefined>;
  tempRoot: string;
  port: number;
  /** Directory of the bun executable; the only non-OS entry on the child's PATH. */
  execDir: string;
}): Record<string, string> {
  assertUsablePort(opts.port);
  const env: Record<string, string> = {};
  for (const key of OS_BASICS) {
    const value = opts.parentEnv[key];
    if (value !== undefined) env[key] = value;
  }
  const root = opts.tempRoot;
  const sysRoot = opts.parentEnv.SystemRoot ?? opts.parentEnv.SYSTEMROOT ?? 'C:\\Windows';
  // NOTE: PATH is NOT inherited. Some services locate the repo from their own
  // file (import.meta.dir), not from cwd — auto-merge-baseline-drift.ts ran
  // `git fetch` and `git worktree add` on the real checkout in the first
  // isolated run (2026-12-03). Without git, gh, node or claude on PATH those
  // spawns fail with ENOENT instead of touching the repo or GitHub.
  const sys32 = `${sysRoot}\\System32`;
  const path = [opts.execDir, sys32, `${sys32}\\Wbem`, `${sys32}\\WindowsPowerShell\\v1.0`].join(
    ';',
  );
  return {
    ...env,
    PATH: path,
    Path: path,
    DATABASE_URL: `file:${root}/data/rapitas.db`,
    RAPITAS_DB_PROVIDER: 'sqlite',
    RAPITAS_DATA_DIR: `${root}/data`,
    RAPITAS_USER_DATABASE: 'off',
    PORT: String(opts.port),
    // Home and temp point into the temp root so ~/.rapitas, ~/.claude and the
    // user's temp files are never read or written.
    HOME: `${root}/home`,
    USERPROFILE: `${root}/home`,
    TEMP: `${root}/tmp`,
    TMP: `${root}/tmp`,
  };
}

/**
 * Read the child's TTL from its `--ttl <seconds>` argument.
 *
 * NOTE: An argument, not an env var — the child's environment is an
 * allow-list, and a new RAPITAS_* variable would also have to be documented in
 * .env.example for a script-only switch.
 *
 * @param argv - Process arguments / プロセスの引数
 * @returns Seconds, or null when missing or not a positive integer / 秒数、不正なら null
 */
export function parseTtlArg(argv: readonly string[]): number | null {
  const i = argv.indexOf('--ttl');
  const raw = i >= 0 ? argv[i + 1] : undefined;
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return null;
  return Number(raw);
}

/**
 * Throw unless the profile response came from the spawned child — another
 * server answering on the port would otherwise be measured by mistake.
 *
 * @param body - Parsed response body / 応答本文
 * @param childPid - PID of the spawned child / 起動した子の PID
 * @throws {Error} When the pid is missing or differs / pid が無いか違うとき
 */
export function assertProfileFromChild(body: unknown, childPid: number): void {
  const pid = (body as { pid?: unknown } | null)?.pid;
  if (pid !== childPid)
    throw new Error(`profile came from pid ${String(pid)}, expected child ${childPid}`);
}

const CPU_LINE = /^\[cpu10s\] percentOfOneCore=([\d.]+) windowMs=(\d+)$/;

/**
 * Format one CPU sample line the child prints.
 *
 * @param percentOfOneCore - CPU over the window / 区間の CPU(1コア比 %)
 * @param windowMs - Window length / 区間の長さ(ms)
 * @returns The line / 出力行
 */
export function formatCpuLine(percentOfOneCore: number, windowMs: number): string {
  return `[cpu10s] percentOfOneCore=${(Math.round(percentOfOneCore * 10) / 10).toFixed(1)} windowMs=${Math.round(windowMs)}`;
}

/**
 * Parse a line printed by {@link formatCpuLine}.
 *
 * @param line - A stdout line / 標準出力の1行
 * @returns The sample, or null for any other line / 標本、該当しなければ null
 */
export function parseCpuLine(line: string): { percentOfOneCore: number; windowMs: number } | null {
  const m = CPU_LINE.exec(line.trim());
  return m ? { percentOfOneCore: Number(m[1]), windowMs: Number(m[2]) } : null;
}

/**
 * Arrange for the process to stop itself: a graceful stop at the TTL and a
 * forced exit after a grace period, so no one ever has to kill it.
 *
 * @param opts - TTL, grace and the side effects / TTL・猶予と副作用
 */
export function armSelfExit(opts: {
  ttlMs: number;
  graceMs: number;
  setTimer: (fn: () => void, ms: number) => void;
  emitStop: () => void;
  exit: (code: number) => void;
}): void {
  opts.setTimer(() => {
    opts.emitStop();
    opts.setTimer(() => opts.exit(0), opts.graceMs);
  }, opts.ttlMs);
}
