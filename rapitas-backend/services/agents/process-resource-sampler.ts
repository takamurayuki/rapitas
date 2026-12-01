/**
 * ProcessResourceSampler
 *
 * Tracks a CLI agent child process's CPU time and RSS while it runs, and
 * reports the last CPU time / peak RSS when sampling stops. No external
 * dependency (no pidusage): Windows takes the values from the shared process
 * table (process-snapshot, read once per 30s for every agent), POSIX reads
 * `/proc/<pid>` directly.
 */

import { readFileSync } from 'fs';
import { createLogger } from '../../config/logger';
import { spawnRecordForPid } from '../../../scripts/process-kill/verified-kill.cjs';
import { startTrackingDescendants, stopTrackingDescendants } from './descendant-tracker';
import { subscribeProcessSnapshots, type ResourceSnapshotEntry } from './process-snapshot';

const logger = createLogger('process-resource-sampler');

/** POSIX polling interval in ms. */
const POLL_INTERVAL_MS = 2000;

// NOTE: Removed the Windows `tasklist /fi "PID eq N" /v` sampler and its
// 2→4→8→16→30s back-off (task 1578). Each sample launched cmd + tasklist
// (~250ms each, measured 2026-10-11) per agent; the same values now come from
// the shared 30s process table (KernelModeTime + UserModeTime, WorkingSetSize),
// so N agents cost one PowerShell launch per period and no tasklist at all.
// The first shared read is taken as soon as the first agent subscribes, so a
// short run alone still gets a value.

/** USER_HZ assumed for /proc/<pid>/stat utime+stime → ms conversion (glibc x86_64 default; no sysconf(_SC_CLK_TCK) equivalent in Node/Bun). */
const ASSUMED_USER_HZ = 100;

interface SamplerEntry {
  /** POSIX chained one-shot timer; null on Windows. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Windows shared-table subscription; null on POSIX. */
  unsubscribe: (() => void) | null;
  /** Creation time of the sampled process, pinned so a reused PID is ignored. */
  birth: string | null;
  /** Last observed cumulative CPU time (ms). Not accumulated across samples — the OS already reports it cumulatively per-process. */
  cpuTimeMs: number | null;
  /** Highest RSS (KB) observed across all samples. */
  peakRssKb: number | null;
}

const registry = new Map<number, SamplerEntry>();

/**
 * Parse a `/proc/<pid>/stat` line into cumulative CPU time (ms).
 *
 * The comm field (2nd field) is parenthesized and may itself contain spaces
 * and `)` characters, so the split point is the LAST `)` in the line rather
 * than a naive whitespace split.
 *
 * @param statLine - Raw contents of /proc/<pid>/stat / stat の生内容
 * @returns CPU time in ms, or null if the line is malformed / パース不能なら null
 */
export function parseProcStatCpuTimeMs(statLine: string): number | null {
  const closeParen = statLine.lastIndexOf(')');
  if (closeParen === -1) return null;
  const rest = statLine
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  // rest[0]=state(3) rest[1]=ppid(4) ... rest[11]=utime(14) rest[12]=stime(15)
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return (utime + stime) * (1000 / ASSUMED_USER_HZ);
}

/**
 * Parse a `/proc/<pid>/status` file's `VmRSS` line into KB.
 *
 * @param statusContent - Raw contents of /proc/<pid>/status / status の生内容
 * @returns RSS in KB, or null if the VmRSS line is absent/malformed / パース不能なら null
 */
export function parseProcStatusRssKb(statusContent: string): number | null {
  const match = statusContent.match(/^VmRSS:\s*(\d+)\s*kB$/m);
  if (!match) return null;
  const kb = parseInt(match[1], 10);
  return Number.isFinite(kb) ? kb : null;
}

/**
 * Read one PID's stats via `/proc` (Linux). Synchronous — `readFileSync` on
 * `/proc` returns instantly (no real I/O and no process launch).
 * On macOS `/proc` does not exist, so this throws and falls through to the
 * caller's try/catch → null, with no separate macOS branch needed.
 *
 * @param pid - Target process ID / 対象PID
 * @returns Parsed stats or null on any failure / 失敗時は null
 */
function readPosixStats(pid: number): { cpuTimeMs: number; peakRssKb: number } | null {
  try {
    const cpuTimeMs = parseProcStatCpuTimeMs(readFileSync(`/proc/${pid}/stat`, 'utf-8'));
    const peakRssKb = parseProcStatusRssKb(readFileSync(`/proc/${pid}/status`, 'utf-8'));
    if (cpuTimeMs === null || peakRssKb === null) return null;
    return { cpuTimeMs, peakRssKb };
  } catch {
    return null;
  }
}

/**
 * Merge one POSIX sample into the registry entry. Failures are swallowed
 * (warn-logged) — the sampler is a best-effort auxiliary measurement and must
 * never affect the agent execution itself.
 *
 * @param pid - Target process ID / 対象PID
 */
function samplePosix(pid: number): void {
  const entry = registry.get(pid);
  if (!entry) return;
  try {
    const stats = readPosixStats(pid);
    if (!stats) return;
    entry.cpuTimeMs = stats.cpuTimeMs;
    entry.peakRssKb = Math.max(entry.peakRssKb ?? 0, stats.peakRssKb);
  } catch (error) {
    logger.warn({ err: error, pid }, '[ProcessResourceSampler] Sample failed');
  }
}

/**
 * Take a PID's values from one shared process table (Windows).
 *
 * @param pid - Target process ID / 対象PID
 * @param rows - Shared table / 共有一覧
 */
function applyWindowsRows(pid: number, rows: ResourceSnapshotEntry[]): void {
  const entry = registry.get(pid);
  if (!entry) return; // stopped while the read was in flight
  const row = rows.find((r) => r.pid === pid);
  if (!row) return; // exited: keep the last values
  // The spawn record's identity wins; otherwise the first row seen pins the birth.
  entry.birth ??= spawnRecordForPid(pid)?.identity?.birth ?? row.birth ?? null;
  if (entry.birth && row.birth && row.birth !== entry.birth) return; // PID reused
  if (typeof row.cpuTimeMs === 'number') entry.cpuTimeMs = row.cpuTimeMs;
  if (typeof row.workingSetKb === 'number')
    entry.peakRssKb = Math.max(entry.peakRssKb ?? 0, row.workingSetKb);
}

/**
 * Start tracking a child process's CPU/RSS. Idempotent — calling twice for
 * the same PID is a no-op.
 *
 * @param pid - Target process ID / 対象PID
 * @param opts.workdir - Worktree the agent runs in; its descendants are kept for
 *        the phase-end residue sweep (task 1575) / エージェントの作業ディレクトリ
 */
export function startResourceSampling(pid: number, opts: { workdir?: string } = {}): void {
  if (registry.has(pid)) return;
  // Every agent run comes through here, so its descendants are recorded too.
  startTrackingDescendants(pid, opts.workdir ? { workdir: opts.workdir } : {});

  const entry: SamplerEntry = {
    timer: null,
    unsubscribe: null,
    birth: null,
    cpuTimeMs: null,
    peakRssKb: null,
  };
  // Registered before subscribing so a synchronous delivery finds the entry.
  registry.set(pid, entry);
  if (process.platform === 'win32') {
    entry.unsubscribe = subscribeProcessSnapshots((rows) => applyWindowsRows(pid, rows));
    return;
  }

  // Chained one-shot timer: a sample is never queued behind another.
  const schedule = (): void => {
    const timer = setTimeout(() => {
      samplePosix(pid);
      if (registry.get(pid) === entry) schedule();
    }, POLL_INTERVAL_MS);
    if (registry.get(pid) === entry) entry.timer = timer;
    else clearTimeout(timer); // raced with stop: no orphan timer
  };
  schedule();
  samplePosix(pid);
}

/**
 * Stop tracking a child process and return its accumulated stats.
 *
 * @param pid - Target process ID / 対象PID
 * @returns Last-observed CPU time (ms) and peak RSS (KB); both null if no sample ever succeeded (e.g. the process exited before the first poll) / 一度も取得できなければ両方 null
 */
export function stopResourceSampling(pid: number): {
  cpuTimeMs: number | null;
  peakRssKb: number | null;
} {
  stopTrackingDescendants(pid);
  const entry = registry.get(pid);
  if (!entry) return { cpuTimeMs: null, peakRssKb: null };
  entry.unsubscribe?.();
  if (entry.timer) clearTimeout(entry.timer);
  // Deleted BEFORE returning so a read still in flight finds no entry to update.
  registry.delete(pid);
  return { cpuTimeMs: entry.cpuTimeMs, peakRssKb: entry.peakRssKb };
}
