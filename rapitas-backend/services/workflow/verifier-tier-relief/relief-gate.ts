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
  /** The verdict counted as a verification (eligible, or relieved). */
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

async function db() {
  return (await import('../../../config/database')).prisma;
}

async function artifactKey(taskId: number) {
  const [{ readVerifySha256 }, { readCriteriaRevision }] = await Promise.all([
    import('../verify-jury-completion'),
    import('../../task/task-criteria-revision'),
  ]);
  const prisma = await db();
  return {
    verifySha256: await readVerifySha256(taskId),
    criteriaRevision: await readCriteriaRevision(prisma, taskId),
  };
}

/**
 * Append one verifier-tier verdict. Writes only for the save-time sources and
 * never throws (a lost row only thins the ledger; it never changes a verdict).
 *
 * @param r - Verdict; the artifact key is read when omitted / 記録する判定
 */
export async function recordTierVerdict(
  r: Omit<TierVerdictRecord, 'verifySha256' | 'criteriaRevision' | 'diffFingerprint'> &
    Partial<Pick<TierVerdictRecord, 'verifySha256' | 'criteriaRevision' | 'diffFingerprint'>>,
): Promise<void> {
  if (!RECORDING_SOURCES.has(r.source)) return;
  try {
    const key =
      r.verifySha256 !== undefined && r.criteriaRevision !== undefined
        ? { verifySha256: r.verifySha256, criteriaRevision: r.criteriaRevision }
        : await artifactKey(r.taskId);
    const payload: TierVerdictRecord = { ...r, ...key, diffFingerprint: r.diffFingerprint ?? null };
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

/** Seats of the newest recorded review of exactly this diff. */
async function reviewSeatsAnswered(taskId: number, diffFingerprint: string): Promise<boolean> {
  const { queryEvents } = await import('../../memory/timeline');
  const { events } = await queryEvents({
    eventType: 'adversarial_review',
    correlationId: `task-${taskId}`,
    limit: 20,
  });
  const review = events.find(
    (e) =>
      (e.payload as { diffFingerprint?: unknown } | undefined)?.diffFingerprint === diffFingerprint,
  );
  return bothReviewerSeatsAnswered((review?.payload as { seats?: unknown } | undefined)?.seats);
}

async function judgeEvidence(taskId: number): Promise<
  TierReliefResult & {
    verifySha256: string | null;
    criteriaRevision: string | null;
    diffFingerprint: string | null;
  }
> {
  const { verifySha256, criteriaRevision } = await artifactKey(taskId);
  const base = { verifySha256, criteriaRevision, diffFingerprint: null };
  if (!verifySha256 || !criteriaRevision)
    return { ...base, relieved: false, missing: ['artifact'] };

  const prisma = await db();
  const session = await prisma.agentSession.findFirst({
    where: { config: { taskId }, worktreePath: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { worktreePath: true },
  });
  const worktreePath = session?.worktreePath ?? null;
  const { currentDiffFingerprint } =
    await import('../../agents/verification/review-diff-fingerprint');
  const diffFingerprint = worktreePath ? await currentDiffFingerprint(taskId, worktreePath) : null;
  if (!worktreePath || !diffFingerprint) {
    // The worktree is gone (post-merge recovery paths): no code can change any
    // more, so a relief recorded for this verify.md + criteria still stands.
    const prior = await priorReliefFor(taskId, { verifySha256, criteriaRevision });
    return { ...base, relieved: prior, missing: prior ? [] : ['diff_fingerprint'] };
  }

  const [{ findJuryGateCompletion }, { loadMeasurementForTarget }, { resolveRuntimeConfig }] =
    await Promise.all([
      import('../verify-jury-completion'),
      import('../../agents/verification/verification-measurement-record'),
      import('../../agents/verification/runtime-smoke/runtime-config'),
    ]);
  const completion = await findJuryGateCompletion(taskId, {
    verifySha256,
    diffFingerprint,
    criteriaRevision,
  });
  const jury = evaluateJuryForRelief(
    completion,
    await reviewSeatsAnswered(taskId, diffFingerprint),
  );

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
    const measured = evaluateMeasuredForRelief(measurement.current?.result ?? null, {
      // Same expression as the enforced gate (verification-gate.ts).
      requireTests: requiresTestsForTask(`${task.title ?? ''}\n${task.description ?? ''}`),
      runtimeConfigured: runtime !== null,
    });
    measuredMissing.push(...measured.missing);
  }
  const missing = [...measuredMissing, ...jury.missing];
  return {
    verifySha256,
    criteriaRevision,
    diffFingerprint,
    relieved: missing.length === 0,
    missing,
  };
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
