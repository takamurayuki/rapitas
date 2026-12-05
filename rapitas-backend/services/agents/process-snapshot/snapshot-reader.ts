/**
 * process-snapshot/snapshot-reader
 *
 * Reads the machine-wide Windows process table, with CPU time and working set,
 * asynchronously: through the persistent PowerShell reader when it is on,
 * otherwise (or when it cannot answer) with one PowerShell call. Not
 * responsible for when it is read (snapshot-feed) or for the synchronous reads
 * the kill path uses (process-table.cjs via listWindowsProcessSnapshot).
 */
import * as childProcess from 'child_process';
import type { ProcessSnapshotEntry } from '../process-tree-kill';
// NOTE: Side effect: binds child_process and turns the reader on in the backend.
import '../process-kill/child-process-binding';
import {
  isPersistentReaderEnabled,
  readWithReader,
} from '../../../../scripts/process-kill/table/persistent-reader.cjs';

/** One process row with the resource columns the sampler needs. */
export type ResourceSnapshotEntry = ProcessSnapshotEntry & {
  /** KernelModeTime + UserModeTime, in whole ms. */
  cpuTimeMs?: number;
  /** WorkingSetSize, in whole KB. */
  workingSetKb?: number;
};

/**
 * How `birth` is computed from CIM's CreationDate.
 *
 * NOTE: Must stay byte-identical to the expression in
 * scripts/process-kill/process-table.cjs (a test pins it). The trackers compare
 * these births with spawn records and kill-time listings from that file; a
 * different value fails every identity check, and nothing gets tracked.
 */
export const WINDOWS_BIRTH_EXPR =
  'if ($_.CreationDate) { $t = $_.CreationDate.ToUniversalTime().Ticks; $t -= $t % 10; $b = [string]$t }';

const SCRIPT = `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$rows = @(Get-CimInstance Win32_Process | ForEach-Object {
  $b = ''
  ${WINDOWS_BIRTH_EXPR}
  [pscustomobject]@{pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; birth=$b; exe=[string]$_.Name; cmd=[string]$_.CommandLine; k=$_.KernelModeTime; u=$_.UserModeTime; ws=$_.WorkingSetSize}
})
@{rows=$rows} | ConvertTo-Json -Depth 3 -Compress
`;

const READ_TIMEOUT_MS = 15_000;

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Parse the reader script's JSON output.
 *
 * @param raw - Script stdout / スクリプトの標準出力
 * @returns Rows with CPU (ms) and memory (KB) as integers / CPU(ms)とメモリ(KB)を整数で持つ行
 * @throws {Error} When the output is not a complete table / 不完全な出力のとき
 */
export function parseResourceTable(raw: string): ResourceSnapshotEntry[] {
  const value = JSON.parse(String(raw || '').trim()) as { rows?: unknown } | null;
  const rows = value && value.rows === null ? [] : value?.rows;
  if (!Array.isArray(rows)) throw new Error('Incomplete process table');
  return rows.map((r: Record<string, unknown> | null) => {
    if (!r || !Number.isInteger(r.pid)) throw new Error('Invalid process row');
    const exe = typeof r.exe === 'string' ? r.exe : '';
    const entry: ResourceSnapshotEntry = {
      pid: r.pid as number,
      ppid: Number.isInteger(r.ppid) ? (r.ppid as number) : 0,
      birth: typeof r.birth === 'string' ? r.birth : '',
      exe,
      cmd: typeof r.cmd === 'string' ? r.cmd : '',
      ...(exe ? { name: exe } : {}),
    };
    const k = finite(r.k);
    const u = finite(r.u);
    const ws = finite(r.ws);
    // CIM reports 100ns units and bytes; AgentExecution.cpuTimeMs / peakRssKb are Int?.
    if (k !== null && u !== null) entry.cpuTimeMs = Math.round((k + u) / 10_000);
    if (ws !== null) entry.workingSetKb = Math.round(ws / 1024);
    return entry;
  });
}

/**
 * The one-shot read: one powershell.exe (the old path, and the reader's fallback).
 *
 * @param timeout - Ceiling in ms / 上限（ms）
 * @returns Script output and the child's pid / 出力と子の PID
 */
function readOnce(timeout: number): Promise<{ body: string; pid?: number }> {
  return new Promise((resolve, reject) => {
    try {
      // Looked up on the namespace at call time so tests that mock child_process reach it.
      const child = childProcess.execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', SCRIPT],
        { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve({ body: String(stdout), pid: child?.pid })),
      );
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Read the whole process table without blocking the event loop.
 *
 * @returns Every process with its resource columns / 全プロセスの行
 * @throws {Error} When PowerShell fails, times out or prints no table / 取得に失敗したとき
 */
export async function readResourceSnapshot(): Promise<ResourceSnapshotEntry[]> {
  const out = isPersistentReaderEnabled()
    ? await readWithReader({ kind: 'resource' }, readOnce, READ_TIMEOUT_MS)
    : await readOnce(READ_TIMEOUT_MS);
  return parseResourceTable(out.body);
}
