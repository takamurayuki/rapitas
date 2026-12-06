/**
 * proposal-outcome-request
 *
 * Tells the backend how a draft card ended (adopted or declined) so ラピ can
 * later learn from the user's edits and refusals. Not responsible for judging
 * whether the user edited anything: the server compares what it stored.
 */
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';

const logger = createLogger('rapi-proposal-outcome');

/**
 * Report the end of a proposal. Never throws and is not awaited by callers: a
 * lost report must not fail a task creation or a discard.
 *
 * @param proposalId - `draft.proposalId` from the draft response / 下書きの記録ID
 * @param outcome - adopted (with the created task ids) or declined / 採否
 * @param taskIds - Ids of the tasks the adoption created / 作成したタスクのID
 */
export async function reportProposalOutcome(
  proposalId: number,
  outcome: 'adopted' | 'declined',
  taskIds?: number[],
): Promise<void> {
  try {
    const res = await fetch(`${API_BASE_URL}/assistant/proposal-outcome`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proposalId, outcome, ...(taskIds?.length ? { taskIds } : {}) }),
    });
    if (!res.ok) logger.warn({ status: res.status }, 'proposal outcome not recorded');
  } catch (err) {
    logger.warn({ err }, 'proposal outcome failed');
  }
}
