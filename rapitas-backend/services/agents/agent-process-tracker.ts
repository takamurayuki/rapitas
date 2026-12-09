/**
 * AgentProcessTracker
 *
 * Persists agent-related process PIDs to files so that zombie processes
 * can be tracked and cleaned up after a crash. Kills go through the shared
 * identity-verified kill (process-kill/): a PID whose birth no longer matches
 * what was recorded is never killed (task 1575). A process started since this
 * backend booted is not a zombie and is left alone (task 1760).
 * NOTE: Never kills the backend or its ancestors — per CLAUDE.md constraint.
 */

import { existsSync, unlinkSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createLogger } from '../../config/logger';
import {
  backendProtectedPids,
  warnIfShadowingBackendPort,
} from './agent-process-tracker-protection';
import { killVerifiedSync, type ProcessIdentity } from './process-kill/verified-kill';
import {
  PID_DIR,
  ensurePidDir,
  isProcessAlive,
  pidFileIdentity,
  writePidFile,
  type ProcessInfo,
} from './process-reap/pid-files';
import { startedSinceBoot } from './process-reap/boot-cutoff';
import { spawnRecordForPid } from '../../../scripts/process-kill/verified-kill.cjs';

export { resetBackendProtectedPidsCache } from './agent-process-tracker-protection';
export { killProcessTreeSafely } from './process-reap/reap-process-tree';

// Re-exported so agent runners get the capture + kill pair from one module. The
// capture includes descendants recorded during the run (descendant-tracker.ts).
export { captureTrackedDescendants as captureDescendants } from './descendant-tracker';

const logger = createLogger('agent-process-tracker');

/**
 * Write a PID file for an agent-related process.
 *
 * @param info - Process info to register / 登録対象のプロセス情報
 */
export function registerProcess(info: ProcessInfo): void {
  try {
    ensurePidDir();
    const filename = `${info.role}-${info.pid}.pid`;
    const filepath = join(PID_DIR, filename);
    // NOTE: The identity is the one read at spawn (process-priority.ts). When
    // that read is still running, the file is written now and rewritten once
    // it finishes. A file without an identity is never killed (task 1575).
    const rec = info.birth ? null : spawnRecordForPid(info.pid);
    if (rec?.state === 'ready' && rec.identity) {
      writePidFile(filepath, { ...info, birth: rec.identity.birth, exe: rec.identity.exe });
    } else {
      writePidFile(filepath, info);
      if (rec?.state === 'pending' && rec.promise) {
        void rec.promise.then((id) => {
          if (id && existsSync(filepath)) {
            writePidFile(filepath, { ...info, birth: id.birth, exe: id.exe });
          }
        });
      }
    }
    logger.info({ pid: info.pid, role: info.role }, '[ProcessTracker] Registered process');
  } catch (error) {
    logger.error({ err: error }, '[ProcessTracker] Failed to register process');
  }
}

/**
 * Remove a PID file to stop tracking a process.
 *
 * @param pid - Process ID to unregister / 対象プロセスID
 */
export function unregisterProcess(pid: number): void {
  try {
    const files = existsSync(PID_DIR) ? readdirSync(PID_DIR) : [];
    for (const file of files) {
      if (file.includes(`-${pid}.pid`)) {
        unlinkSync(join(PID_DIR, file));
        logger.info({ pid }, '[ProcessTracker] Unregistered process');
        return;
      }
    }
  } catch (error) {
    logger.error({ err: error, pid }, '[ProcessTracker] Failed to unregister process');
  }
}

const namedPastCeiling = new Set<string>(); // each past-ceiling file is warned once

function isPastCeiling(info: ProcessInfo, ceiling?: { maxAgeMs: number; now?: number }): boolean {
  if (!ceiling) return false;
  const startedMs = Date.parse(info.startedAt);
  if (!Number.isFinite(startedMs)) return false;
  const ageMs = (ceiling.now ?? Date.now()) - startedMs;
  if (ageMs <= ceiling.maxAgeMs) return false;
  const key = `${info.pid}:${info.startedAt}`;
  if (!namedPastCeiling.has(key)) {
    namedPastCeiling.add(key);
    logger.warn(
      { pid: info.pid, taskId: info.taskId, exe: info.exe, ageMinutes: Math.round(ageMs / 60_000) },
      '[ProcessTracker] Live tracked process older than the aux ceiling; not waited on',
    );
  }
  return true;
}

/**
 * Count tracked processes of a role whose PID is still alive. Consumed by the
 * task-boundary restart governance (quiescence condition b: no live auxiliary
 * CLI children). Stale PID files (dead process, unparsable content) are
 * removed on the way, so a leaked file can never pin the count above zero
 * forever and permanently block the boundary restart.
 *
 * With `maxAgeMs`, an older live process is left out and warned once: no aux
 * call runs that long, so it is an orphan or a reused PID.
 *
 * @param role - Tracked role to count / 集計対象のロール
 * @param ceiling - Optional age ceiling and clock / 任意の経過時間の上限と現在時刻
 * @returns Number of live tracked processes for the role / 生存中の追跡プロセス数
 */
export function countLiveTrackedProcesses(
  role: ProcessInfo['role'],
  ceiling?: { maxAgeMs: number; now?: number },
): number {
  try {
    if (!existsSync(PID_DIR)) {
      return 0;
    }
    const files = readdirSync(PID_DIR).filter(
      (f) => f.startsWith(`${role}-`) && f.endsWith('.pid'),
    );
    let live = 0;
    for (const file of files) {
      const filepath = join(PID_DIR, file);
      try {
        const info: ProcessInfo = JSON.parse(readFileSync(filepath, 'utf-8'));
        if (isProcessAlive(info.pid)) {
          if (!isPastCeiling(info, ceiling)) live++;
        } else {
          unlinkSync(filepath);
        }
      } catch {
        // Unparsable = untrackable; remove so it cannot inflate future counts.
        try {
          unlinkSync(filepath);
        } catch {
          // ignore
        }
      }
    }
    return live;
  } catch (error) {
    // NOTE: Fail-open (0): an fs error must not wedge the boundary restart forever.
    logger.warn({ err: error, role }, '[ProcessTracker] Failed to count live processes');
    return 0;
  }
}

/**
 * Scan all PID files, kill zombie processes, and remove their PID files.
 * Processes started since this backend booted keep running and keep their file.
 * Protects any process listening on port 3001.
 *
 * @returns Number of processes killed / killしたプロセス数
 */
export function cleanupZombieProcesses(): number {
  let killedCount = 0;

  try {
    if (!existsSync(PID_DIR)) {
      return 0;
    }

    const files = readdirSync(PID_DIR).filter((f) => f.endsWith('.pid'));
    if (files.length === 0) {
      return 0;
    }

    logger.info(
      { count: files.length },
      '[ProcessTracker] Scanning PID files for zombie processes',
    );

    const identities: ProcessIdentity[] = [];
    for (const file of files) {
      const filepath = join(PID_DIR, file);
      try {
        const content = readFileSync(filepath, 'utf-8');
        const info: ProcessInfo = JSON.parse(content);

        if (!isProcessAlive(info.pid)) {
          unlinkSync(filepath);
          logger.info(
            { pid: info.pid, role: info.role },
            '[ProcessTracker] Removed stale PID file',
          );
          continue;
        }

        // NOTE: Protect the backend itself — not merely whatever holds its port.
        if (backendProtectedPids().has(info.pid)) {
          logger.warn(
            { pid: info.pid },
            '[ProcessTracker] Skipping process — it is the backend or an ancestor of it',
          );
          unlinkSync(filepath);
          continue;
        }
        // NOTE: A legacy file (no spawn time, no birth) cannot prove that the
        // live PID is still the process it recorded. It used to be killed with
        // `taskkill /F /T` regardless, the shape that can take explorer.exe
        // down after PID reuse (task 1575, 2026-11-27).
        const identity = pidFileIdentity(info);
        // NOTE: Warm-up runs this minutes after boot, so agents already running
        // have files here. Keep theirs: deleting one loses track of the agent
        // and stops the pending identity rewrite (task 1760).
        if (startedSinceBoot(info, identity)) {
          logger.info(
            { pid: info.pid, role: info.role },
            '[ProcessTracker] Started since this backend booted — left running',
          );
          continue;
        }
        unlinkSync(filepath);
        if (!identity) {
          logger.warn(
            { pid: info.pid, role: info.role },
            '[ProcessTracker] Legacy PID file without identity — removed without killing',
          );
          continue;
        }
        warnIfShadowingBackendPort(info.pid);
        identities.push(identity);
      } catch (fileError) {
        logger.warn({ err: fileError, file }, '[ProcessTracker] Invalid PID file, removing');
        try {
          unlinkSync(filepath);
        } catch {
          // ignore
        }
      }
    }

    if (identities.length > 0) {
      logger.info(
        { pids: identities.map((i) => i.pid) },
        '[ProcessTracker] Killing zombie processes after identity check',
      );
      // One table read and one kill helper for every file.
      const report = killVerifiedSync({
        targets: identities,
        tree: true,
        source: 'pid-file-cleanup',
        reason: 'zombie agent process from a PID file',
        protectedPids: backendProtectedPids(),
        timeoutMs: 15_000,
      });
      const roots = new Set(identities.map((i) => i.pid));
      killedCount = report.killed.filter((p) => roots.has(p)).length;
    }
  } catch (error) {
    logger.error({ err: error }, '[ProcessTracker] Failed to cleanup zombie processes');
  }

  if (killedCount > 0) {
    logger.info({ killedCount }, '[ProcessTracker] Zombie cleanup complete');
  }

  return killedCount;
}

/**
 * Delete all PID files without killing processes (for dev.js startup cleanup).
 */
export function clearAllPidFiles(): void {
  try {
    if (!existsSync(PID_DIR)) {
      return;
    }

    const files = readdirSync(PID_DIR).filter((f) => f.endsWith('.pid'));
    for (const file of files) {
      try {
        unlinkSync(join(PID_DIR, file));
      } catch {
        // ignore
      }
    }

    if (files.length > 0) {
      logger.info({ count: files.length }, '[ProcessTracker] Cleared all PID files');
    }
  } catch (error) {
    logger.error({ err: error }, '[ProcessTracker] Failed to clear PID files');
  }
}
