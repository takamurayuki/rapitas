/**
 * tick-read-mode
 *
 * Switch between the narrowed tick reads (task 1683) and the reads they
 * replaced, so a test can measure and compare both on the same data. Production
 * code never changes it. Not responsible for the reads themselves.
 */

let legacy = false;

/**
 * Choose which reads the tick uses (tests only).
 *
 * @param next - `legacy: true` runs the pre-task reads / 変更前の照会を使う
 */
export function configureTickReads(next: { legacy?: boolean }): void {
  legacy = next.legacy ?? legacy;
}

/**
 * Whether the pre-task reads are selected.
 *
 * @returns True for the pre-task reads / 変更前の照会なら true
 */
export function usesLegacyTickReads(): boolean {
  return legacy;
}

/** Back to the default (narrowed) reads. */
export function resetTickReads(): void {
  legacy = false;
}
