/**
 * implementation-done
 *
 * Decides whether the implement tab may show the done check from the latest
 * self-verification. Not responsible for the verify-phase statuses; the tab bar
 * checks those itself.
 */
import type { ImplementationVerification } from './implementation-summary.types';

/**
 * Whether the implementer's latest self-verification passed on the current code.
 * A run whose freshness is unknown (`stale: null`) does not count: a pass left over
 * from before a repair round must not mark the rework as done.
 *
 * @param verification - Latest self-verification, or null / 最新の自己検証
 * @returns True when it completed, passed and ran on the current HEAD / 現在のコードで合格したとき true
 */
export function isSelfVerificationPassedOnCurrentCode(
  verification: ImplementationVerification | null | undefined,
): boolean {
  return (
    !!verification &&
    verification.status === 'completed' &&
    verification.ok === true &&
    !verification.unverifiable &&
    verification.stale === false
  );
}
