/**
 * relief-conditions
 *
 * Pure predicates deciding whether a verify verdict from a model BELOW the
 * executor's tier may still proceed (task 1589): the measured automated
 * checks must have actually run and passed, and the adversarial diff review of
 * the same diff must have explicitly passed with both reviewer seats
 * answering. Each predicate returns what is missing so a hold can say why.
 * Not responsible for reading any record (relief-gate.ts) or for the
 * eligibility judgement itself (verifier-eligibility.ts).
 */
import type {
  VerificationCheck,
  VerificationResult,
} from '../../agents/verification/automated-verifier';
import type { JuryGateCompletion } from '../verify-jury-completion';

/** Outcome of one relief predicate: `missing` names every unmet condition. */
export interface ReliefCheck {
  ok: boolean;
  missing: string[];
}

/** Checks that only advise and never decide a verdict (automated-verifier.ts). */
const ADVISORY_CHECKS: ReadonlySet<VerificationCheck['name']> = new Set(['scope', 'acceptance']);

/** Lint / type / test must always have run: their absence is "not measured", never "not applicable". */
const ALWAYS_REQUIRED: ReadonlyArray<VerificationCheck['name']> = ['lint', 'typecheck', 'test'];

function passedForReal(c: VerificationCheck | undefined): boolean {
  return !!c && c.ran && c.ok && !c.unverifiable && !c.indeterminate;
}

/**
 * Whether the measured verification is strong enough to stand in for a
 * same-tier verifier. A required check that is absent or `ran:false` counts as
 * missing — "not applicable" and "not executed" cannot be told apart, so
 * neither relieves.
 *
 * @param result - Measured result for this diff, or null / 実測の結果（無ければ null）
 * @param opts.requireTests - Same flag the enforced gate uses (requiresTestsForTask) / テスト必須か
 * @param opts.runtimeConfigured - Whether the task has a runtime config / 起動設定があるか
 * @returns ok and the unmet conditions / 判定と不足している条件
 */
export function evaluateMeasuredForRelief(
  result: VerificationResult | null,
  opts: { requireTests: boolean; runtimeConfigured: boolean },
): ReliefCheck {
  if (!result) return { ok: false, missing: ['measurement'] };
  const missing: string[] = [];
  if (result.ok !== true) missing.push('overall_ok');
  if (result.verdict !== 'pass') missing.push('verdict');
  if (result.unverifiable) missing.push('unverifiable');

  const required: VerificationCheck['name'][] = [...ALWAYS_REQUIRED];
  if (opts.requireTests) required.push('coverage', 'red-state');
  if (opts.runtimeConfigured) required.push('runtime');
  const byName = new Map(result.checks.map((c) => [c.name, c]));
  for (const name of required) {
    if (!passedForReal(byName.get(name))) missing.push(name);
  }
  // Diff-derived checks (format, generated-sync, file-size, tamper, …) appear
  // only when relevant; when present they must not have failed.
  for (const c of result.checks) {
    if (ADVISORY_CHECKS.has(c.name) || required.includes(c.name)) continue;
    if (!c.ok || c.unverifiable || c.indeterminate) missing.push(c.name);
  }
  return { ok: missing.length === 0, missing };
}

/**
 * Whether the diff review's completion record is an explicit, undisturbed pass.
 * `unknown` (disabled, no diff, no answer), a stopped gate, a verdict flipped
 * by follow-up deferral, or a short panel never relieves.
 *
 * @param completion - Completion record for this verify.md + diff + criteria, or null / 差分レビューの完了記録
 * @param seatsAnswered - Whether both reviewer seats answered / レビュー席2つが回答したか
 * @returns ok and the unmet conditions / 判定と不足している条件
 */
export function evaluateJuryForRelief(
  completion: JuryGateCompletion | null,
  seatsAnswered: boolean,
): ReliefCheck {
  if (!completion) return { ok: false, missing: ['jury_completion'] };
  const missing: string[] = [];
  if (completion.outcome !== 'passed') missing.push('jury_outcome');
  if (completion.verdict !== 'pass') missing.push('jury_verdict');
  if (completion.juryRunId == null) missing.push('jury_run');
  if (completion.followUp?.verdictChanged === true) missing.push('jury_follow_up');
  if (!seatsAnswered) missing.push('jury_seats');
  return { ok: missing.length === 0, missing };
}

/**
 * Whether both reviewer seats of a recorded review returned a verdict. The
 * verifier seat does not vote, so it never stands in for a reviewer.
 *
 * @param seats - `seats` of the jury completion record for this key (absent on older records) / 完了記録の席
 * @returns True only when reviewer-1 and reviewer-2 both answered pass/fail / 両席が回答したか
 */
export function bothReviewerSeatsAnswered(seats: unknown): boolean {
  if (!Array.isArray(seats)) return false;
  const answered = (seatId: string) =>
    seats.some((s) => {
      const seat = s as { seatId?: unknown; verdict?: unknown } | null;
      return seat?.seatId === seatId && (seat.verdict === 'pass' || seat.verdict === 'fail');
    });
  return answered('reviewer-1') && answered('reviewer-2');
}
