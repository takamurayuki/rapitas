/**
 * verifier-eligibility-deferral
 *
 * The deferral bookkeeping of the verifier-eligibility gate: the two
 * transition causes that mark a completion withheld until the verifier's model
 * is reported, and the write that settles such a deferral once the CLI
 * epilogue has judged the ended run. Not responsible for the judgement itself
 * (verifier-eligibility.ts).
 *
 * NOTE: Split out of verifier-eligibility.ts unchanged (file-size limit, task
 * 1589); verifier-eligibility.ts re-exports the causes so its export surface
 * is the same as before.
 */
import { createLogger } from '../../config/logger';

const log = createLogger('workflow:verifier-eligibility');

/** Transition cause of a completion withheld until the verifier's model is reported. */
export const VERIFIER_ELIGIBILITY_DEFERRED_CAUSE = 'verifier_eligibility_deferred';

/**
 * Transition cause recorded when the CLI epilogue judges the ended run
 * eligible after a deferral. Without it the deferral stayed the newest verify
 * record and every completion path refused, even once the PR merged
 * (trial task #1498, #1553).
 */
export const VERIFIER_ELIGIBILITY_SETTLED_CAUSE = 'verifier_eligibility_settled';

/**
 * Record that a deferral is settled, when the newest verify record is one.
 * Never throws: a failed write leaves the deferral, which only withholds.
 *
 * @param taskId - Task / タスクID
 * @param fromStatus - Workflow status the caller evaluated / 評価時の状態
 * @param sessionId - Session for the transition record / セッションID
 * @param verifierModel - Model the verifier reported, when known / 検証役の報告モデル
 */
export async function settleDeferral(
  taskId: number,
  fromStatus: string | undefined,
  sessionId: number | undefined,
  verifierModel: string | null,
): Promise<void> {
  try {
    const { prisma } = await import('../../config/database');
    const latest = await prisma.workflowTransition.findFirst({
      where: {
        taskId,
        cause: {
          in: [
            'file_saved:verify',
            VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
            VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { cause: true },
    });
    if (latest?.cause !== VERIFIER_ELIGIBILITY_DEFERRED_CAUSE) return;
    const { recordTransition } = await import('./transition-recorder');
    await recordTransition({
      taskId,
      fromStatus: fromStatus ?? 'verify_done',
      toStatus: fromStatus ?? 'verify_done',
      actor: 'system',
      cause: VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
      phase: 'verify',
      sessionId,
      metadata: { source: 'cli_epilogue', verifierModel },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[verifier-eligibility] could not record the deferral settled');
  }
}
