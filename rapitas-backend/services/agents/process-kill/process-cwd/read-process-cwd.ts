/**
 * process-cwd/read-process-cwd
 *
 * Reads the working directory and creation time of other processes on Windows
 * by running the embedded script in a child PowerShell. Not responsible for
 * selecting which processes to read or stop. Other platforms return nothing.
 */
// NOTE: Namespace import: many backend tests mock child_process without
// `execFile`, and a named import would then fail to load this whole graph.
import * as childProcess from 'child_process';
import { CWD_PIDS_ENV, encodedCwdScript } from './windows-cwd-script';

/** One process's working directory, tied to its identity by `birth`. */
export interface ProcessCwd {
  cwd: string;
  /** Creation time in the process table's unit (see process-table.cjs). */
  birth: string;
}

/** Result of one batched read. */
export interface CwdReadResult {
  cwds: Map<number, ProcessCwd>;
  /** PIDs that could not be opened or read. */
  unreadable: number;
}

/** Runs the script for the PIDs and returns its stdout; injectable for tests. */
export type CwdScriptRunner = (pids: number[]) => Promise<string>;

const READ_TIMEOUT_MS = 10_000;
// The script converts each PID with [int]; a larger value would fail the whole read.
const MAX_WINDOWS_PID = 0x7fff_ffff;

const runPowerShell: CwdScriptRunner = (pids) =>
  new Promise((resolve, reject) => {
    childProcess.execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCwdScript()],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: READ_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, [CWD_PIDS_ENV]: pids.join(',') },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout));
        // NOTE: err.message carries the whole encoded script; keep the log short.
        reject(
          new Error(
            `cwd read failed (code=${err.code ?? '-'}, signal=${err.signal ?? '-'}): ${String(stderr).slice(0, 300)}`,
          ),
        );
      },
    );
  });

/**
 * Whether a cwd read can be trusted. The target may change directory while it
 * is read, and a torn read pairs one version's length with the other's text
 * (task-2 -> task-10 read as "task-1"). Both reads must agree, and the path
 * must end in the separator Windows always keeps on the current directory, so
 * a read cut short by the old length is never mistaken for a shorter path.
 *
 * @param cwd - First read / 1回目の読取
 * @param check - Second read / 2回目の読取
 * @returns True when the read is consistent / 一貫していれば true
 */
function isSettledCwd(cwd: string, check: unknown): boolean {
  return cwd.length > 0 && check === cwd && cwd.endsWith('\\');
}

/**
 * Parse the script's JSON output.
 *
 * @param raw - Script stdout / スクリプトの出力
 * @returns Valid rows by pid and the unreadable count / PID ごとの結果と読めなかった件数
 * @throws {Error} When the output is not a complete result / 不完全な出力のとき
 */
export function parseCwdOutput(raw: string): CwdReadResult {
  const value = JSON.parse(raw.trim()) as { rows?: unknown; unreadable?: unknown } | null;
  if (!value || !Array.isArray(value.rows)) throw new Error('Incomplete cwd output');
  const cwds = new Map<number, ProcessCwd>();
  type Row = { pid?: unknown; cwd?: unknown; check?: unknown; birth?: unknown } | null;
  for (const row of value.rows as Row[]) {
    if (!row || !Number.isSafeInteger(row.pid)) continue;
    const { cwd, check, birth } = row;
    if (typeof cwd !== 'string' || !isSettledCwd(cwd, check)) continue;
    if (typeof birth !== 'string' || !/^\d+$/.test(birth)) continue;
    cwds.set(row.pid as number, { cwd, birth });
  }
  return {
    cwds,
    unreadable: Number.isSafeInteger(value.unreadable) ? Number(value.unreadable) : 0,
  };
}

/**
 * Read the working directories of the given processes (Windows only).
 *
 * @param pids - Processes to read / 読む対象の PID
 * @param run - Script runner (test injection) / 実行の差し替え
 * @returns Readable processes by pid; empty off Windows / 読めたプロセス
 * @throws {Error} When the child fails, times out or prints garbage / 取得全体の失敗
 */
export async function readProcessCwds(
  pids: number[],
  run: CwdScriptRunner = runPowerShell,
): Promise<CwdReadResult> {
  const ids = [
    ...new Set(pids.filter((p) => Number.isSafeInteger(p) && p > 0 && p <= MAX_WINDOWS_PID)),
  ];
  if (process.platform !== 'win32' || ids.length === 0) return { cwds: new Map(), unreadable: 0 };
  return parseCwdOutput(await run(ids));
}
