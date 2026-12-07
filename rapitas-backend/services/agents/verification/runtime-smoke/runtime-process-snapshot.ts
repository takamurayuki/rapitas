/** Nonblocking OS snapshot. Failure rejects; callers must keep ownership held. */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { readFile, readdir } from 'fs/promises';
import type { RuntimeProcessIdentity } from './runtime-process-identity';

const exec = promisify(execFile);

/**
 * Ceiling for one OS process enumeration. Generous on purpose — see the call
 * site's note; a slow enumeration under load must not be mistaken for a hang.
 */
export const SNAPSHOT_TIMEOUT_MS = 30_000;

export interface RuntimeProcessSnapshot {
  processes: RuntimeProcessIdentity[];
  protectedPids: Set<number>;
  listeners?: Array<{ port: number; pid: number }>;
}

export function ownsRuntimePort(
  snapshot: RuntimeProcessSnapshot,
  identities: RuntimeProcessIdentity[],
  port: number,
): boolean {
  if (!snapshot.listeners) return false;
  const owners = snapshot.listeners.filter((listener) => listener.port === port);
  const pids = new Set(identities.map((identity) => identity.pid));
  return owners.length > 0 && owners.every((owner) => pids.has(owner.pid));
}

/** What a snapshot read includes. */
export interface RuntimeSnapshotOptions {
  /**
   * Read the TCP listener table too (default true). Get-NetTCPConnection alone
   * costs ~1 s of CPU per call (measured 2026-12-07), so a poll that only
   * follows the process tree passes false.
   */
  listeners?: boolean;
}

/**
 * The PowerShell program of one Windows snapshot.
 *
 * @param opts - Whether to read listeners / 待受を読むか
 * @returns Script text / スクリプト
 */
export function buildWindowsRuntimeScript(opts: RuntimeSnapshotOptions = {}): string {
  const listeners =
    opts.listeners === false
      ? `$listeners = $null
$protected = @()`
      : `$listeners = @(Get-NetTCPConnection -State Listen | ForEach-Object { [pscustomobject]@{port=[int]$_.LocalPort; pid=[int]$_.OwningProcess} })
$protected = @($listeners | Where-Object port -eq 3001 | ForEach-Object {$_.pid})`;
  return `
$ErrorActionPreference = 'Stop'
# execFile decodes UTF-8. CP932 bytes for characters such as ソ contain 0x5c,
# which otherwise becomes an invalid JSON escape and blocks verified cleanup.
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,CommandLine | ForEach-Object {
  [pscustomobject]@{pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; birth=([string]$_.CreationDate.ToUniversalTime().Ticks); exe=[string]$_.Name; command=[string]$_.CommandLine}
})
${listeners}
@{processes=$rows; protectedPids=$protected; listeners=$listeners} | ConvertTo-Json -Depth 4 -Compress
`;
}

/**
 * Parse and validate one Windows snapshot; anything incomplete rejects it.
 *
 * @param raw - Script output / スクリプトの出力
 * @param opts - What the read asked for / 読み取りの指定
 * @returns Snapshot / スナップショット
 * @throws {Error} When a field is missing or malformed / 欠損・不正のとき
 */
export function parseWindowsRuntimeSnapshot(
  raw: string,
  opts: RuntimeSnapshotOptions = {},
): RuntimeProcessSnapshot {
  const value = JSON.parse(raw);
  const withListeners = opts.listeners !== false;
  if (!Array.isArray(value.processes) || !Array.isArray(value.protectedPids)) {
    throw new Error('Incomplete OS process snapshot');
  }
  for (const row of value.processes) {
    if (
      !Number.isInteger(row?.pid) ||
      !Number.isInteger(row?.parentPid) ||
      typeof row.birth !== 'string' ||
      !/^\d+$/.test(row.birth) ||
      typeof row.command !== 'string' ||
      (row.exe !== undefined && typeof row.exe !== 'string')
    ) {
      throw new Error('Invalid OS process identity');
    }
  }
  if (!value.protectedPids.every((pid: unknown) => Number.isInteger(pid))) {
    throw new Error('Invalid protected process list');
  }
  if (
    withListeners &&
    (!Array.isArray(value.listeners) ||
      !value.listeners.every(
        (v: { port: number; pid: number }) =>
          Number.isInteger(v?.port) &&
          v.port > 0 &&
          v.port < 65536 &&
          Number.isInteger(v.pid) &&
          v.pid > 0,
      ))
  ) {
    throw new Error('Missing or invalid listener ownership');
  }
  return {
    processes: value.processes,
    protectedPids: new Set<number>([process.pid, ...value.protectedPids]),
    listeners: withListeners ? value.listeners : undefined,
  };
}

/** Linux starttime is field 22, expressed in ticks since system boot. */
export function parseLinuxRuntimeStat(stat: string, command: string): RuntimeProcessIdentity {
  const end = stat.lastIndexOf(')');
  const pid = Number(stat.slice(0, stat.indexOf(' ')));
  const fields = stat
    .slice(end + 2)
    .trim()
    .split(/\s+/);
  if (
    end < 0 ||
    !Number.isInteger(pid) ||
    !/^\d+$/.test(fields[19] ?? '') ||
    !Number.isInteger(Number(fields[1]))
  )
    throw new Error('Invalid Linux process identity');
  return {
    pid,
    parentPid: Number(fields[1]),
    birth: fields[19],
    exe: stat.slice(stat.indexOf('(') + 1, end),
    command,
  };
}

/** Parse `ss -H -ltnp`; anonymous listener owners are explicitly unknown (PID 0). */
export function parseLinuxRuntimeListeners(raw: string): Array<{ port: number; pid: number }> {
  const listeners: Array<{ port: number; pid: number }> = [];
  for (const line of raw.split('\n').filter((row) => row.trim())) {
    const columns = line.trim().split(/\s+/);
    const match = columns[3]?.match(/:(\d+)$/);
    if (columns[0] !== 'LISTEN' || !match) throw new Error('Invalid ss listener output');
    const port = Number(match[1]);
    if (port <= 0 || port > 65535) throw new Error('Invalid listener port');
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((item) => Number(item[1]));
    for (const pid of pids.length ? pids : [0]) listeners.push({ port, pid });
  }
  return listeners;
}

/**
 * Read the OS process table (and, by default, the listener table).
 *
 * @param opts - Whether to read listeners / 待受を読むか
 * @returns Snapshot / スナップショット
 * @throws {Error} When the read fails or is incomplete / 読み取り失敗・不完全のとき
 */
export async function readRuntimeProcessSnapshot(
  opts: RuntimeSnapshotOptions = {},
): Promise<RuntimeProcessSnapshot> {
  if (process.platform === 'win32') {
    const { stdout } = await exec(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', buildWindowsRuntimeScript(opts)],
      {
        windowsHide: true,
        // Measured 2026-09-27: enumerating 525 processes plus the listener table
        // takes ~1.6 s on an idle machine, but the ownership tracker runs this
        // every 2.5 s while a dev server compiles in a worktree, and one call
        // was killed at the old 10 s ceiling (SIGTERM, empty stderr, truncated
        // stdout). That single timeout aborted the whole launch, which is why
        // runtime smoke had not verified once since 09-22. Kept bounded — a
        // genuinely hung PowerShell must still be cut, just not a slow one.
        timeout: SNAPSHOT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    return parseWindowsRuntimeSnapshot(stdout, opts);
  }
  if (process.platform !== 'linux') {
    // Do not silently substitute PID-only identity on an unsupported OS.
    throw new Error(`Runtime process identity unavailable on ${process.platform}`);
  }
  const processes: RuntimeProcessIdentity[] = [];
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const [stat, cmd] = await Promise.all([
        readFile(`/proc/${name}/stat`, 'utf8'),
        readFile(`/proc/${name}/cmdline`, 'utf8'),
      ]);
      processes.push(parseLinuxRuntimeStat(stat, cmd.replace(/\0/g, ' ').trim()));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  // ss is read-only. Its failure cannot authorize any stop operation.
  const { stdout } = await exec('ss', ['-H', '-ltnp'], { timeout: 5000 });
  const listeners = parseLinuxRuntimeListeners(stdout);
  const protectedPids = new Set<number>([process.pid]);
  for (const listener of listeners.filter((item) => item.port === 3001)) {
    if (listener.pid === 0) throw new Error('Cannot identify backend listener owner');
    protectedPids.add(listener.pid);
  }
  return { processes, protectedPids, listeners };
}
