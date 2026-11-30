/**
 * process-reap/pid-files
 *
 * Where agent PID files live, what they record, and whether their processes are
 * still alive. Split out of agent-process-tracker.ts (task 1641) so the tracker
 * and the reap can share it without importing each other. Not responsible for
 * killing anything.
 */
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { isPidAlive } from '../../../utils/common/pid-alive';
import type { ProcessIdentity } from '../process-kill/verified-kill';

/** Process info recorded in PID files. */
export interface ProcessInfo {
  pid: number;
  role: 'worker' | 'cli-agent';
  taskId?: number;
  executionId?: number;
  startedAt: string;
  parentPid: number;
  /**
   * When the process was spawned (epoch ms). Its birth must fall inside the
   * spawn window for a later cleanup to kill it (task 1575: PID reuse).
   */
  spawnedAtMs?: number;
  /** Exact birth (UTC ticks), when the caller read it from a process table. */
  birth?: string;
  /** Executable name, when known. */
  exe?: string;
}

/** Directory holding one PID file per tracked agent process. */
export const PID_DIR = join(process.cwd(), '.agent-pids');

/**
 * The identity a PID file proves, or null for a legacy file without one.
 *
 * @param info - Parsed PID file / PID ファイルの内容
 * @returns Identity to verify before killing / 停止前に照合する身元
 */
export function pidFileIdentity(info: ProcessInfo): ProcessIdentity | null {
  // NOTE: Only an exact birth plus exe proves the PID (task 1575, Q1). A
  // spawnedAtMs-only file (the previous format) is treated as legacy.
  if (typeof info.birth === 'string' && /^\d+$/.test(info.birth) && info.exe) {
    return { pid: info.pid, birth: info.birth, exe: info.exe, spec: 'pid-file' };
  }
  return null;
}

/**
 * Write (or overwrite) one PID file.
 *
 * @param filepath - Target path / 書き込み先
 * @param info - Process info / プロセス情報
 */
export function writePidFile(filepath: string, info: ProcessInfo): void {
  writeFileSync(filepath, JSON.stringify(info, null, 2), 'utf-8');
}

/**
 * Ensure the PID directory exists.
 */
export function ensurePidDir(): void {
  if (!existsSync(PID_DIR)) {
    mkdirSync(PID_DIR, { recursive: true });
  }
}

/**
 * Check whether a process is still alive (cross-platform).
 *
 * @param pid - Process ID to check / チェック対象のプロセスID
 * @returns true if the process is alive / 生存していれば true
 */
export function isProcessAlive(pid: number): boolean {
  // NOTE: In-process; this used to run a blocking execSync tasklist per PID file.
  return isPidAlive(pid);
}
