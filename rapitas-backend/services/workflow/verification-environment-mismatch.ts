/**
 * Verification Environment Mismatch
 *
 * Names the environment components that differ when an earlier pass on the
 * same code was not reused. Diagnostic only: it never changes the reuse
 * decision and never throws.
 */
import { createLogger } from '../../config/logger';
import type { EnvironmentParts } from './verification-environment-snapshot';

const log = createLogger('services:workflow:verification-job-reuse');

/** Fixed order, so records and logs read the same everywhere. */
export const ENVIRONMENT_COMPONENTS = [
  'dependencies',
  'code',
  'env',
  'settings',
  'base',
  'tools',
] as const;

/** An earlier run in another environment, and what differed. */
export interface EnvironmentMismatch {
  runId: string;
  differing: string[];
}

/**
 * Report which components differ between an earlier run and now.
 *
 * @param taskId - Task being verified. / 対象タスクID
 * @param earlier - The earlier run's id and its component hashes (absent for old records). / 以前の実行
 * @param partsNow - Component hashes of the environment now. / 現在の要素別ハッシュ
 * @param report - Receives the mismatch when one is found. / 差分の受け手
 */
export function noteEnvironmentMismatch(
  taskId: number,
  earlier: { runId: string; environmentParts?: EnvironmentParts | null },
  partsNow: EnvironmentParts | null,
  report?: (mismatch: EnvironmentMismatch) => void,
): void {
  try {
    if (!earlier.environmentParts || !partsNow) return;
    // Only components both sides know are compared; a missing one is not a difference.
    const differing = ENVIRONMENT_COMPONENTS.filter(
      (c) => c in earlier.environmentParts! && earlier.environmentParts![c] !== partsNow[c],
    );
    if (differing.length === 0) return;
    log.info(
      { taskId, comparedRunId: earlier.runId, differing },
      '[verification-reuse] environment differs',
    );
    report?.({ runId: earlier.runId, differing });
  } catch {
    // Diagnostics must never change the reuse decision.
  }
}
