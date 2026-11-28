/**
 * verifier-eligibility-relief
 *
 * The verifier-eligibility gate's two calls into the below-tier relief
 * (task 1589): asking whether a below-tier-only verdict may proceed, and
 * recording an eligible verdict as the tier comparison's denominator. Both
 * swallow failures so the gate's stop / proceed decision never depends on the
 * relief module loading. Not responsible for the relief rules
 * (verifier-tier-relief/).
 */
import { createLogger } from '../../config/logger';
import type { ExecutorRef } from '../ai/model-tier-table/seat-planner';
import type { VerifierEligibility } from './verifier-eligibility';

const log = createLogger('workflow:verifier-eligibility');

/**
 * Ask the tier relief whether a below-tier-only verdict may proceed. Never
 * throws: an unloadable relief module is "not relieved", which keeps the hold.
 *
 * @param taskId - Task / タスクID
 * @param source - Which gate asks / 呼び出し元のゲート
 * @param j - The below-tier judgement / 格が下の判定
 * @returns Whether it is relieved and what is missing / 緩和の可否と不足条件
 */
export async function reliefFor(
  taskId: number,
  source: string,
  j: { model: string | null; verifierTier?: string; executor: ExecutorRef | null },
): Promise<{ relieved: boolean; missing: string[] }> {
  try {
    const { evaluateTierRelief } = await import('./verifier-tier-relief');
    return await evaluateTierRelief({
      taskId,
      source,
      judgement: {
        verifierModel: j.model,
        verifierTier: j.verifierTier ?? null,
        executor: j.executor,
      },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[verifier-eligibility] tier relief unavailable — holding');
    return { relieved: false, missing: ['evaluation_error'] };
  }
}

/**
 * Record an eligible verdict for the tier comparison (denominator). Never throws.
 * recordTierVerdict writes it only when the jury passed the same key.
 *
 * @param taskId - Task / タスクID
 * @param source - Which gate judged / 判定したゲート
 * @param j - The eligible judgement / 適格の判定
 */
export async function recordEligible(
  taskId: number,
  source: string,
  j: Extract<VerifierEligibility, { status: 'eligible' }>,
): Promise<void> {
  try {
    const { recordTierVerdict } = await import('./verifier-tier-relief');
    await recordTierVerdict({
      taskId,
      verifierModel: j.model,
      verifierTier: j.verifierTier ?? null,
      executorModel: j.executor.modelId,
      executorTier: j.executor.tier,
      executorVerified: j.executor.verified,
      belowTier: false,
      relieved: false,
      proceeded: true,
      missing: [],
      source,
    });
  } catch {
    // The ledger is observational; a lost row never changes the verdict.
  }
}
