/**
 * verifier-eligibility
 *
 * Decides whether the verify phase's verdict may count as a verification at
 * the completion gate: the model that ran the verifier / auto_verifier phase
 * must be one the tier table allows to review (registered, current, review
 * column) and at least the executor's tier (追補5: レビュー役 ≧ 実行役). A
 * verdict from any other model is HELD for a human (review-hold.ts) instead
 * of completing the task. Not responsible for choosing the verifier's model
 * (role-route-inputs.ts) — routing may still run an ineligible model when
 * nothing eligible is usable; this gate is what keeps that run from passing.
 *
 * Only the model the run REPORTED (AgentExecution.modelName, written when the
 * run ends) counts. What it was launched with (the role's explicit model, the
 * route pin) is a plan, not evidence: a run planned as Opus may have fallen
 * back to another model (G2 routing1 re-review item 5).
 *  - Still running and not reported yet (verify.md is usually PUT mid-run):
 *    the decision is DEFERRED — completion is withheld and the run's epilogue
 *    (or the manual post-run settle) judges again once the model is reported.
 *  - Ended without a report: unverified → held.
 *  - Record unreadable: the gate STOPS (held when the hold can be written,
 *    stopped either way) — "could not check" never allows completion.
 */
import { createLogger } from '../../config/logger';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import type { ExecutorRef } from '../ai/model-tier-table/seat-planner';
import { REVIEW_ROLES } from './review-floor';
import { judgeModelForReview } from './verifier-model-eligibility';
import type { CompletionCheckSource } from './verifier-completion-check';
import {
  VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
  settleDeferral,
} from './verifier-eligibility-deferral';
import { recordEligible, reliefFor } from './verifier-eligibility-relief';

const log = createLogger('workflow:verifier-eligibility');

// NOTE: Moved to verifier-eligibility-deferral.ts (file-size limit, task 1589);
// re-exported so every importer keeps reading them from here.
export {
  VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
  VERIFIER_ELIGIBILITY_SETTLED_CAUSE,
} from './verifier-eligibility-deferral';

/** Run statuses in which a missing modelName only means "not reported YET". */
const LIVE_RUN_STATUSES = new Set(['pending', 'running', 'waiting_for_input']);

/**
 * When the check runs: `in_run` = the HTTP verify.md save while the verifier
 * may still be running; `after_run` = the run has ended and saved its result.
 */
export type EligibilityPhase = 'in_run' | 'after_run';

/** Outcome of the eligibility check. */
export type VerifierEligibility =
  /** No verifier-role run exists (e.g. verify.md written by a human): nothing to judge. */
  | { status: 'no_verifier_run' }
  | {
      status: 'eligible';
      role: string;
      model: string;
      executor: ExecutorRef;
      verifierTier?: string;
    }
  /** The run is live and has not reported its model yet: judge again after it ends. */
  | { status: 'unreported'; role: string; model: null; executor: null; reason: string }
  | {
      status: 'ineligible' | 'unverified';
      role: string;
      model: string | null;
      executor: ExecutorRef | null;
      /** One-line reason shown on the hold. */
      reason: string;
      /** The ONLY defect is a verifier below the executor's tier (task 1589 relief). */
      belowTierOnly?: boolean;
      verifierTier?: string;
    }
  /** The record could not be read; the gate stops. */
  | { status: 'lookup_failed'; role: null; model: null; executor: null; reason: string };

/**
 * Tier of a review-capable model, read through the shared tier rule: judged
 * against a premium (top) executor, it either passes or names its tier.
 */
function verifierTierOf(role: string, model: string, executor: ExecutorRef): string | undefined {
  const probe = judgeModelForReview(role, model, { ...executor, tier: 'premium' });
  if (probe.ok) return 'premium';
  return /（([^（）]+)）が/.exec(probe.reason)?.[1];
}

/**
 * Judge the newest verifier-role run of a task.
 *
 * @param taskId - Task whose verify.md is being completed / タスクID
 * @param phase - Whether the run may still be live (default after_run) / 実行中か実行後か
 * @returns The judgement / 判定
 */
export async function judgeVerifierEligibility(
  taskId: number,
  phase: EligibilityPhase = 'after_run',
): Promise<VerifierEligibility> {
  try {
    const { prisma } = await import('../../config/database');
    const run = await prisma.agentExecution.findFirst({
      where: {
        ...NOT_REVIEW_COST_ROW,
        session: {
          mode: { in: [...REVIEW_ROLES].map((r) => `workflow-${r}`) },
          config: { taskId },
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { modelName: true, status: true, session: { select: { mode: true } } },
    });
    if (!run) return { status: 'no_verifier_run' };
    const role = (run.session?.mode ?? 'workflow-verifier').replace(/^workflow-/, '');
    const model = run.modelName?.trim();
    if (!model) {
      if (phase === 'in_run' && LIVE_RUN_STATUSES.has(run.status ?? '')) {
        return {
          status: 'unreported',
          role,
          model: null,
          executor: null,
          reason: `${role} の実行が実際のモデルをまだ報告していない`,
        };
      }
      return {
        status: 'unverified',
        role,
        model: null,
        executor: null,
        reason: `${role} がどのモデルで動いたかを実行記録から確認できない`,
      };
    }
    const { resolveExecutor } = await import('../ai/model-tier-table/executor-model');
    const executor = await resolveExecutor(taskId);
    // NOTE: The tier rule moved to verifier-model-eligibility.ts so the
    // budget dispatch guard applies it before launch; wording is unchanged.
    const verdict = judgeModelForReview(role, model, executor);
    if (!verdict.ok) {
      // Below-tier only = the same model passes once no executor tier is required.
      const belowTierOnly = judgeModelForReview(role, model, { ...executor, tier: 'free' }).ok;
      return {
        status: 'ineligible',
        role,
        model,
        executor,
        reason: verdict.reason,
        ...(belowTierOnly
          ? { belowTierOnly: true, verifierTier: verifierTierOf(role, model, executor) }
          : {}),
      };
    }
    return {
      status: 'eligible',
      role,
      model,
      executor,
      verifierTier: verifierTierOf(role, model, executor),
    };
  } catch (err) {
    log.warn({ err, taskId }, '[verifier-eligibility] run record unreadable — gate stops');
    return {
      status: 'lookup_failed',
      role: null,
      model: null,
      executor: null,
      reason: '検証役の実行記録を読めず、適格性を確認できない',
    };
  }
}

/** What the caller must do: only 'ok' lets the verdict proceed to completion. */
export type EligibilityGateOutcome =
  | 'ok'
  | 'held'
  | 'cas_lost'
  | 'deferred'
  | 'unreadable'
  /** Below-tier only, and the caller asked to judge relief after the diff review. */
  | 'relief_pending';

/**
 * Stop the verdict from counting unless its verifier is confirmed eligible:
 * defer while the model is not reported yet, hold for a human when the
 * verifier is ineligible / unverified / unreadable. A no-op only for an
 * eligible verifier or when no verifier run exists.
 *
 * @param p.taskId - Task / タスクID
 * @param p.fromStatus - Workflow status the caller evaluated / 評価時の状態
 * @param p.source - Which gate / どのゲートか
 * @param p.sessionId - Session for the transition record / セッションID
 * @param p.phase - in_run (HTTP save) or after_run (default) / 実行中か実行後か
 * @param p.reliefMode - `pending` returns relief_pending for a below-tier-only verdict
 *   so the caller can judge it after the diff review; `evaluate` (default) judges now /
 *   格のみ不適格の判定を後回しにするか
 * @returns 'ok' only when the verdict may be used; anything else means stop / 結果
 */
export async function holdIfVerifierIneligible(p: {
  taskId: number;
  fromStatus?: string;
  source: 'http_save' | 'cli_epilogue' | 'manual_settle' | CompletionCheckSource;
  sessionId?: number;
  phase?: EligibilityPhase;
  reliefMode?: 'pending' | 'evaluate';
}): Promise<{ outcome: EligibilityGateOutcome; judgement: VerifierEligibility }> {
  const judgement = await judgeVerifierEligibility(p.taskId, p.phase ?? 'after_run');
  // Only the post-jury re-judgement records a pass (plan 12, task 1589).
  if (judgement.status === 'eligible' && p.reliefMode !== 'pending')
    await recordEligible(p.taskId, p.source, judgement);
  if (judgement.status === 'eligible' || judgement.status === 'no_verifier_run') {
    // Only the CLI epilogue: it judges the ENDED run and then goes on to the
    // PR, so its verdict is what the deferral was waiting for. The manual
    // route settles through verifier-eligibility-settle.ts instead.
    if (p.source === 'cli_epilogue') {
      await settleDeferral(
        p.taskId,
        p.fromStatus,
        p.sessionId,
        judgement.status === 'eligible' ? judgement.model : null,
      );
    }
    return { outcome: 'ok', judgement };
  }
  if (judgement.status === 'unreported') {
    log.info(
      { taskId: p.taskId, role: judgement.role, source: p.source },
      '[verifier-eligibility] verifier model not reported yet — completion deferred until the run ends',
    );
    const { recordTransition } = await import('./transition-recorder');
    // Best-effort record: the deferral itself is the stop, not this row.
    await recordTransition({
      taskId: p.taskId,
      fromStatus: p.fromStatus ?? 'verify_done',
      toStatus: p.fromStatus ?? 'verify_done',
      actor: 'system',
      cause: VERIFIER_ELIGIBILITY_DEFERRED_CAUSE,
      phase: 'verify',
      sessionId: p.sessionId,
      metadata: { verifierRole: judgement.role, source: p.source },
    }).catch(() => {});
    return { outcome: 'deferred', judgement };
  }
  // Task 1589: a verdict whose only defect is the verifier's tier proceeds when
  // the measured checks and the diff review of this same diff both passed.
  let reliefMissing: string[] | null = null;
  if (judgement.status === 'ineligible' && judgement.belowTierOnly) {
    if (p.reliefMode === 'pending') return { outcome: 'relief_pending', judgement };
    const relief = await reliefFor(p.taskId, p.source, judgement);
    if (relief.relieved) {
      log.info(
        { taskId: p.taskId, model: judgement.model, source: p.source },
        '[verifier-eligibility] below-tier verifier relieved by measured checks + diff review',
      );
      if (p.source === 'cli_epilogue') {
        await settleDeferral(p.taskId, p.fromStatus, p.sessionId, judgement.model);
      }
      return { outcome: 'ok', judgement };
    }
    reliefMissing = relief.missing;
  }
  log.warn(
    { taskId: p.taskId, ...judgement, source: p.source },
    '[verifier-eligibility] verify verdict is not an eligible verification — holding for a human',
  );
  const { holdForHumanReview } = await import('./review-hold');
  const held = await holdForHumanReview({
    taskId: p.taskId,
    fromStatus: p.fromStatus,
    reason: 'ineligible_verifier',
    detail: reliefMissing
      ? `${judgement.reason}（緩和の条件が不足: ${reliefMissing.join(', ')}）`
      : judgement.reason,
    findings: [],
    source: p.source,
    sessionId: p.sessionId,
    extra: {
      verifierRole: judgement.role,
      verifierModel: judgement.model,
      executorModel: judgement.executor?.modelId ?? null,
      executorVerified: judgement.executor?.verified ?? null,
      ...(reliefMissing ? { reliefMissing } : {}),
    },
  }).catch((err: unknown) => {
    log.warn(
      { err, taskId: p.taskId },
      '[verifier-eligibility] hold write failed — still stopping',
    );
    return 'cas_lost' as const;
  });
  // An unreadable record is a stop even when the hold was written: the caller
  // must never read it as "checked and fine".
  return { outcome: judgement.status === 'lookup_failed' ? 'unreadable' : held, judgement };
}
