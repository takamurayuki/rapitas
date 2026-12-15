/**
 * Keyring Guard
 *
 * Decides whether it is safe to call the OS keyring in this process right now.
 * It does not call the keyring itself; callers skip the call when denied.
 */

import fs from 'fs';

// NOTE: @napi-rs/keyring on Linux waits for its D-Bus socket with select(),
// which only handles descriptor numbers below FD_SETSIZE (1024). Above that the
// call never returns and spins on the main thread (tasks 1784 and 1787).
export const KEYRING_FD_LIMIT = 1024;

// More than one probe: a single low hole in an otherwise full table would hide
// that the keyring's next descriptors land at or above the limit.
export const KEYRING_FD_PROBE_COUNT = 16;

export type KeyringAccess = { allowed: true } | { allowed: false; reason: string };

export interface KeyringGuardDeps {
  platform?: NodeJS.Platform;
  open?: () => number;
  close?: (fd: number) => void;
}

/**
 * Probe which descriptor numbers the OS would hand out next. The result is not
 * cached because the descriptor table changes while the process runs. Callers
 * must not `await` between this check and the keyring call.
 *
 * @param deps - Overrides for tests / テスト用の差し替え
 * @returns Whether the keyring may be called, with the reason when not / 呼んでよいかと、不可の理由
 */
export function checkKeyringAccess(deps: KeyringGuardDeps = {}): KeyringAccess {
  if ((deps.platform ?? process.platform) !== 'linux') return { allowed: true };

  // NOTE: default import access (fs.openSync) keeps modules loadable in tests
  // that replace `fs` with a partial fake.
  const open = deps.open ?? (() => fs.openSync('/dev/null', 'r'));
  const close = deps.close ?? ((fd: number) => fs.closeSync(fd));
  const opened: number[] = [];

  try {
    for (let i = 0; i < KEYRING_FD_PROBE_COUNT; i += 1) {
      const fd = open();
      opened.push(fd);
      if (fd >= KEYRING_FD_LIMIT) {
        return {
          allowed: false,
          reason: `OS keyring skipped: file descriptor ${fd} is at or above ${KEYRING_FD_LIMIT}`,
        };
      }
    }
    return { allowed: true };
  } catch (error) {
    // Safety could not be confirmed, so the keyring is not called.
    const code =
      (error as NodeJS.ErrnoException | null)?.code ??
      (error instanceof Error ? error.message : String(error));
    return { allowed: false, reason: `OS keyring skipped: file descriptor probe failed (${code})` };
  } finally {
    for (const fd of opened) {
      try {
        close(fd);
      } catch {
        // One failed close must not leave the remaining probes open.
      }
    }
  }
}
