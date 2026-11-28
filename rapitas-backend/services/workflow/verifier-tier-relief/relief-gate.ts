/**
 * relief-gate
 *
 * Reads the evidence a below-tier verify verdict needs to proceed (task 1589)
 * — the measured automated checks and the diff review's completion record for
 * this exact verify.md, diff and criteria revision — judges it with
 * relief-conditions.ts, and records every verifier-tier verdict
 * (`verifier_tier_verdict`) so the daily report can compare tiers. Never
 * throws: anything unreadable is "not relieved", which keeps the hold.
 * Not responsible for the hold itself (verifier-eligibility.ts) or for the
 * aggregation (relief-ledger.ts).
 */
import { createLogger } from '../../../config/logger';
import type { ExecutorRef } from '../../ai/model-tier-table/seat-planner';
import {
  bothReviewerSeatsAnswered,
  evaluateJuryForRelief,
  evaluateMeasuredForRelief,
} from './relief-conditions';
import { completionFor, isJuryPass, readReliefKey } from './relief-key';

const log = createLogger('workflow:verifier-tier-relief');

/** Timeline event of one verifier-tier verdict. */
export const TIER_VERDICT_EVENT = 'verifier_tier_verdict' as const;

/** Only the two save-time gates record: later completion paths re-ask every minute. */
const RECORDING_SOURCES: ReadonlySet<string> = new Set(['http_save', 'cli_epilogue']);

/** One recorded verdict (timeline payload). */
export interface TierVerdictRecord {
  taskId: number;
  verifySha256: string | null;
  diffFingerprint: string | null;
  criteriaRevision: string | null;
  verifierModel: string | null;
  verifierTier: string | null;
  executorModel: string | null;
  executorTier: string | null;
  executorVerified: boolean | null;
  /** The verifier sat below the executor's tier. */
  belowTier: boolean;
  /** The below-tier verdict was let through on measured checks + review. */
  relieved: boolean;
  /**
   * The verdict counted as a verification (eligible, or relieved). Written
   * only once the jury passed this exact key, so both groups share one
   * definition of a pass (plan 12, task 1589).
   */
  proceeded: boolean;
  /** Unmet relief conditions (empty unless a below-tier verdict was held). */
  missing: string[];
  source: string;
}

/** What the gate needs to know about the judged verdict. */
export interface TierJudgementRef {
  verifierModel: string | null;
  verifierTier: string | null;
  executor: ExecutorRef | null;
}

/** Result of a relief evaluation. */
export interface TierReliefResult {
  relieved: boolean;
  missing: string[];
}

/**
 * Append one verifier-tier verdict. Writes only for the save-time sources and
 * never throws (a lost row only thins the ledger; it never changes a verdict).
 * A `proceeded:true` row is written only when the jury completion record for
 * the same verify.md + diff + criteria is an explicit pass; otherwise nothing
 * is written, so a verdict the jury later stopped never enters the
 * denominator or the 30-pass threshold.
 *
 * @param r - Verdict; the key is read when omitted / 記録する判定（鍵は省略時に読む）
 */
export async function recordTierVerdict(
  r: Omit<TierVerdictRecord, 'verifySha256' | 'criteriaRevision' | 'diffFingerprint'> &
    Partial<Pick<TierVerdictRecord, 'verifySha256' | 'criteriaRevision' | 'diffFingerprint'>>,
): Promise<void> {
  if (!RECORDING_SOURCES.has(r.source)) return;
  try {
    const key =
      r.verifySha256 !== undefined &&
      r.criteriaRevision !== undefined &&
      r.diffFingerprint !== undefined
        ? {
            verifySha256: r.verifySha256,
            criteriaRevision: r.criteriaRevision,
            diffFingerprint: r.diffFingerprint,
          }
        : await readReliefKey(r.taskId);
    if (r.proceeded && !isJuryPass(await completionFor(r.taskId, key))) return;
    const payload: TierVerdictRecord = {
      ...r,
      verifySha256: key.verifySha256,
      criteriaRevision: key.criteriaRevision,
      diffFingerprint: key.diffFingerprint,
    };
    const { appendEvent } = await import('../../memory/timeline');
    await appendEvent({
      eventType: TIER_VERDICT_EVENT,
      actorType: 'system',
      payload: { ...payload },
      correlationId: `task-${r.taskId}`,
    });
  } catch (err) {
    log.warn({ err, taskId: r.taskId }, '[tier-relief] could not record the verifier-tier verdict');
  }
}

/** A relief already recorded for this verify.md + criteria (used once the worktree is gone). */
async function priorReliefFor(
  taskId: number,
  key: { verifySha256: string; criteriaRevision: string },
): Promise<boolean> {
  const { queryEvents } = await import('../../memory/timeline');
  const { events } = await queryEvents({
    eventType: TIER_VERDICT_EVENT,
    correlationId: `task-${taskId}`,
    limit: 20,
  });
  return events.some((e) => {
    const p = e.payload as Partial<TierVerdictRecord> | undefined;
    return (
      p?.relieved === true &&
      p.verifySha256 === key.verifySha256 &&
      p.criteriaRevision === key.criteriaRevision
    );
  });
}

type Evidence = TierReliefResult & {
  verifySha256: string | null;
  criteriaRevision: string | null;
  diffFingerprint: string | null;
};

async function judgeEvidence(taskId: number): Promise<Evidence> {
  const key = await readReliefKey(taskId);
  const { verifySha256, criteriaRevision, diffFingerprint, worktreePath } = key;
  const out = (relieved: boolean, missing: string[]): Evidence => ({
    verifySha256,
    criteriaRevision,
    diffFingerprint,
    relieved,
    missing,
  });
  if (!verifySha256 || !criteriaRevision) return out(false, ['artifact']);
  if (key.worktreeGone) {
    // The worktree directory is gone (post-merge recovery paths): no code can
    // change any more, so a relief recorded for this verify.md + criteria stands.
    const prior = await priorReliefFor(taskId, { verifySha256, criteriaRevision });
    return out(prior, prior ? [] : ['worktree_gone']);
  }
  // The worktree still exists but its diff could not be read (git error, empty
  // diff): never fall back to an old relief (verify R1).
  if (!diffFingerprint || !worktreePath) return out(false, ['diff_fingerprint']);

  const [{ loadMeasurementForTarget }, { resolveRuntimeConfig }] = await Promise.all([
    import('../../agents/verification/verification-measurement-record'),
    import('../../agents/verification/runtime-smoke/runtime-config'),
  ]);
  // Seats come from this completion record only — never from another run's
  // adversarial_review event (verify R4).
  const completion = await completionFor(taskId, key);
  const jury = evaluateJuryForRelief(completion, bothReviewerSeatsAnswered(completion?.seats));

  const prisma = (await import('../../../config/database')).prisma;
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { title: true, description: true },
  });
  const measuredMissing: string[] = [];
  if (!task) measuredMissing.push('task');
  else {
    const { requiresTestsForTask } = await import('../../agents/verification/automated-verifier');
    const measurement = await loadMeasurementForTarget(taskId, { worktreePath, diffFingerprint });
    const runtime = await resolveRuntimeConfig({ workdir: worktreePath, taskId });
    // A config that exists but cannot be read is "could not check", not "no runtime" (verify R2).
    if (runtime?.error || (runtime && !runtime.config)) measuredMissing.push('runtime_config');
    const measured = evaluateMeasuredForRelief(measurement.current?.result ?? null, {
      // Same expression as the enforced gate (verification-gate.ts).
      requireTests: requiresTestsForTask(`${task.title ?? ''}\n${task.description ?? ''}`),
      runtimeConfigured: runtime !== null,
    });
    measuredMissing.push(...measured.missing);
  }
  const missing = [...measuredMissing, ...jury.missing];
  return out(missing.length === 0, missing);
}

/**
 * Decide whether a verdict whose ONLY defect is a verifier below the
 * executor's tier may proceed, and record the decision. Never throws.
 *
 * @param p.taskId - Task / タスクID
 * @param p.source - Which gate asks (records only for http_save / cli_epilogue) / 呼び出し元
 * @param p.judgement - Verifier and executor of the judged verdict / 判定の検証役と実行役
 * @returns Whether it is relieved and what is missing otherwise / 緩和の可否と不足条件
 */
export async function evaluateTierRelief(p: {
  taskId: number;
  source: string;
  judgement: TierJudgementRef;
}): Promise<TierReliefResult> {
  let result: Awaited<ReturnType<typeof judgeEvidence>>;
  try {
    result = await judgeEvidence(p.taskId);
  } catch (err) {
    log.warn({ err, taskId: p.taskId }, '[tier-relief] evidence unreadable — not relieved');
    result = {
      verifySha256: null,
      criteriaRevision: null,
      diffFingerprint: null,
      relieved: false,
      missing: ['evaluation_error'],
    };
  }
  await recordTierVerdict({
    taskId: p.taskId,
    verifySha256: result.verifySha256,
    criteriaRevision: result.criteriaRevision,
    diffFingerprint: result.diffFingerprint,
    verifierModel: p.judgement.verifierModel,
    verifierTier: p.judgement.verifierTier,
    executorModel: p.judgement.executor?.modelId ?? null,
    executorTier: p.judgement.executor?.tier ?? null,
    executorVerified: p.judgement.executor?.verified ?? null,
    belowTier: true,
    relieved: result.relieved,
    proceeded: result.relieved,
    missing: result.missing,
    source: p.source,
  });
  return { relieved: result.relieved, missing: result.missing };
}
