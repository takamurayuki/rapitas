/**
 * process-reap/boot-cutoff
 *
 * Tells whether a tracked process was started since this backend booted, so the
 * startup cleanup never treats a running agent as a leftover (task 1760). Not
 * responsible for identity checks or for killing anything.
 */
import { msToTicks } from '../../../../scripts/process-kill/verified-kill.cjs';
import type { ProcessIdentity } from '../process-kill/verified-kill';
import type { ProcessInfo } from './pid-files';

/**
 * When this backend process started (epoch ms). Fixed at load so that a later
 * clock correction cannot move the boundary.
 */
export const BACKEND_BOOT_MS = Date.now() - Math.round(process.uptime() * 1000);

/**
 * Check whether a PID file's process was started at or after this backend's boot.
 * An exact birth decides alone; `startedAt` is used only without an identity.
 *
 * @param info - Parsed PID file / PID ファイルの内容
 * @param identity - Identity the file proves, or null / ファイルが示す身元
 * @param bootMs - Backend boot time (epoch ms) / backend の起動時刻
 * @param platform - OS of the process table / プロセス表の OS
 * @returns true when the process must be left alone / 起動以後なら true
 */
export function startedSinceBoot(
  info: Pick<ProcessInfo, 'startedAt'>,
  identity: ProcessIdentity | null,
  bootMs: number = BACKEND_BOOT_MS,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (identity?.birth) {
    // NOTE: POSIX births come from `ps lstart` (whole seconds), so a child born
    // in the boot second would otherwise look older than the backend.
    const boundary = platform === 'win32' ? bootMs : Math.floor(bootMs / 1000) * 1000;
    return BigInt(identity.birth) >= BigInt(msToTicks(boundary));
  }
  // An unparsable startedAt is NaN and compares false.
  return Date.parse(info.startedAt) >= bootMs;
}
