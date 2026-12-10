/**
 * adversarial-review-record
 *
 * Persists what one adversarial diff review produced: the `adversarial_review`
 * timeline event and the review's spend. Not responsible for the verdict, nor
 * for deciding whether a review is recorded at all (the caller skips dry runs).
 */
import { appendEvent } from '../../memory/timeline';
import { summarisePanel } from './juror-unknown-reason';
import type { DiffReviewResult, JurorVerdict } from './adversarial-diff-review-verdict';
import type { TwoSeatRun } from './two-seat-jury-run';

interface ReviewRecordParams {
  taskId: number;
  /** Final result, after the post-filters and the unavailable-jury decision. */
  result: DiffReviewResult;
  /** Jurors as the run returned them — not `result.jurors`. */
  jurors: JurorVerdict[];
  run: Pick<TwoSeatRun, 'seating' | 'planned' | 'asked'>;
  measured: { measuredVerification: string | null; stale: boolean };
  diffFingerprint: DiffReviewResult['diffFingerprint'];
}

/** Payload of the `adversarial_review` event; panel-health.routes.ts reads these keys. */
function buildReviewPayload(params: ReviewRecordParams) {
  const { taskId, result, jurors, run, measured, diffFingerprint } = params;
  return {
    taskId,
    form: 'two_seat',
    verdict: result.verdict,
    severity: result.severity,
    jurors: jurors.map((j) => ({
      provider: j.provider,
      model: j.model,
      seatId: (j as { seatId?: string }).seatId,
      role: (j as { role?: string }).role,
      verdict: j.verdict,
      severity: j.severity,
      reasons: j.reasons,
      unknownReason: j.unknownReason,
      findings: j.findings,
      costUsd: j.usage?.costUsd,
      tokensUsed: j.usage?.tokensUsed,
    })),
    seats: result.seats ?? [],
    seating: run.seating, // who sat where and why, incl. unmet seats (追補5)
    // Findings of both reviewers, kept on PASS too (minor → recorded
    // only), with the verifier's check on the disputed ones.
    findings: result.findings ?? [],
    dispute: result.dispute,
    // Findings deferred to follow-up concerns (count, reasons, verdict changed).
    followUp: result.followUp,
    awaitingHuman: result.awaitingHuman,
    unavailableRisk: result.unavailableRisk,
    // Whether the jury saw a measured verification (independence audit),
    // and whether one existed but was about another diff/worktree.
    measuredInput: measured.measuredVerification != null,
    measurementStale: measured.stale,
    diffFingerprint,
    // Seats planned vs seats asked, so a review that ran on one reviewer
    // never reads as a full panel.
    panel: summarisePanel({
      planned: run.planned.map((seat) => ({ label: seat.seatId })),
      asked: run.asked.map((seat) => ({ label: seat.seatId })),
      jurors: jurors.map((j) => ({
        label: (j as { seatId?: string }).seatId ?? `${j.provider}:${j.model ?? ''}`,
        verdict: j.verdict,
        unknownReason: j.unknownReason,
      })),
    }),
  };
}

/**
 * Record one review: the per-seat timeline event, then the spend.
 *
 * NOTE: No try/catch here on purpose — a synchronous failure must reach the
 * review's own catch, which applies the unavailable-jury risk policy.
 *
 * @param params - Reviewed task, final result and the run's seats / 対象タスク・最終判定・席の情報
 * @returns Resolves once the spend is recorded; the event write is not awaited. / 費用の記録後に完了（イベントの書き込みは待たない）
 */
export async function recordAdversarialReview(params: ReviewRecordParams): Promise<void> {
  const { taskId, result, jurors } = params;
  void appendEvent({
    eventType: 'adversarial_review',
    actorType: 'system',
    payload: buildReviewPayload(params),
    correlationId: `task-${taskId}`,
  }).catch(() => {});
  // Spend of this review (verifier included), as AgentExecution rows under
  // the task's newest session. Imported lazily so tests that do not mock it
  // never evaluate the database-backed module at load time.
  const { recordReviewCost } = await import('./review-cost-record');
  await recordReviewCost({ taskId, jurors, verdict: result.verdict });
}
