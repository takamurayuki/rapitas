/**
 * verify-claim-loader
 *
 * Looks up the self-verification job a verify.md cites in its `json:verify-claim`
 * block, so the three validateVerify call sites share one fetch path.
 * It does not judge the report; that is verify-claim.ts.
 */
import { createLogger } from '../../config/logger';
import { getJobByRunId } from './verification-job-store';
import { parseVerifyClaim, type MeasuredVerification } from './verify-claim';
import { findCriteria } from './verify-claim-template';

const log = createLogger('services:workflow:verify-claim-loader');

/** The job with its criteria snapshot; a reused result records it on its source run. */
async function getJobWithCriteria(taskId: number, runId: string) {
  const job = await getJobByRunId(taskId, runId);
  if (!job || Array.isArray(job.acceptanceCriteria)) return job;
  const criteria = await findCriteria(taskId, job, getJobByRunId);
  if (criteria) return { ...job, acceptanceCriteria: criteria };
  log.warn({ taskId, runId }, '[verify-claim] no criteria snapshot; criteria count not checked');
  return job;
}

/**
 * Fetch the measured job for the claim in a verify.md.
 *
 * @param taskId - Task the report belongs to; jobs of other tasks are never returned. / 対象タスクID
 * @param content - verify.md body. / verify.md 本文
 * @returns undefined when there is no usable claim (nothing to look up); otherwise the job or a fetch error. / 実測。主張が無ければ undefined
 */
export async function loadMeasuredVerification(
  taskId: number,
  content: string,
): Promise<MeasuredVerification | undefined> {
  const parsed = parseVerifyClaim(content);
  if (parsed.kind !== 'ok') return undefined;
  try {
    const job = await getJobWithCriteria(taskId, parsed.claim.runId);
    if (parsed.claim.overall !== 'failure') return { job };
    // Only a failure claim can be exempted; an unreadable context exempts nothing.
    const exemption = await import('./verify-exemption-context')
      .then((m) => m.loadVerifyExemptionContext(taskId))
      .catch(() => undefined);
    return exemption ? { job, exemption } : { job };
  } catch (error) {
    // Fail closed: an unreadable job must not let a success claim through.
    return { job: null, fetchError: error instanceof Error ? error.message : String(error) };
  }
}
