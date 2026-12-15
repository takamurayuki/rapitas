/**
 * StartupAfterReady
 *
 * Work that must wait until the server is declared ready: writing during the
 * warm-up window failed with SQLite I/O errors (#1323). Not responsible for the
 * warm-up sequence itself (startup-warmup.ts).
 */
import { createLogger } from '../../config/logger';
import { markWarmupComplete } from './startup-readiness';
import { sweepInterruptedStages } from '../workflow/verify-stage/stage-query';

const log = createLogger('server');

/**
 * Declare the warm-up complete, then close the post-verify stages the previous
 * process left unfinished. Never rejects.
 */
export async function completeWarmupThenSweep(): Promise<void> {
  markWarmupComplete();
  try {
    const closed = await sweepInterruptedStages();
    if (closed > 0) log.info({ closed }, 'Closed interrupted verify stages');
  } catch (err) {
    log.warn({ err }, 'Failed to close interrupted verify stages');
  }
}
