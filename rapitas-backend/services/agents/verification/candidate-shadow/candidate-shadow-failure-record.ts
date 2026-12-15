/**
 * candidate-shadow-failure-record
 *
 * Stores a candidate call that produced no answer. Not responsible for deciding
 * which routes record failures (candidate-shadow-run.ts) or for the comparisons
 * and their criteria (candidate-shadow-ledger.ts, which skips these rows).
 */
import { createLogger } from '../../../../config/logger';
import { appendEvent } from '../../../memory/timeline';
import { CANDIDATE_SHADOW_EVENT, type CandidateFailureRow } from './candidate-shadow-types';

const log = createLogger('verification:candidate-shadow');

/**
 * Store one failed call. Never throws.
 *
 * @param row - The failure / 失敗の1件
 */
export async function recordCandidateFailure(row: CandidateFailureRow): Promise<void> {
  try {
    await appendEvent({
      eventType: CANDIDATE_SHADOW_EVENT,
      actorType: 'system',
      payload: { ...row },
      correlationId: `task-${row.taskId}`,
    });
  } catch (err) {
    log.warn({ err, taskId: row.taskId }, '[candidate-shadow] failure not written');
  }
}
