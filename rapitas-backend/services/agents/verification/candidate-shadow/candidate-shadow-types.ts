/**
 * candidate-shadow-types
 *
 * Types and fixed criteria of the candidate-model shadow: a model that might
 * replace a reviewer seat is asked the same review in the background and
 * compared with the seat that decided. Not responsible for running, storing or
 * judging anything.
 */
import type { ModelVendor } from '../../../ai/model-tier-table/tier-table';
import type { ReviewVerdict } from '../adversarial-diff-review-verdict';

/** NOTE: Separate from light_seat_shadow, whose reader would count these rows. */
export const CANDIDATE_SHADOW_EVENT = 'candidate_shadow';
/** actorId of the rows that take a daily slot; every other row is a comparison. */
export const CANDIDATE_RESERVATION_ACTOR = 'candidate-shadow:reservation';

// NOTE: Replacement criteria (owner decision, same as task 1627). Constants on
// purpose: an environment override would be a way to switch the bar off.
export const CANDIDATE_MIN_COUNT = 50;
export const CANDIDATE_MIN_AGREE_RATE = 0.98;
/** Only the newest judged records count, so a later drift is not diluted away. */
export const CANDIDATE_WINDOW = 100;

export const CANDIDATE_DEFAULT_DAILY_CAP = 20;

/** Operator settings; the defaults run nothing. */
export interface CandidateShadowConfig {
  /** Share of reviews to shadow, 0..1. */
  rate: number;
  /** Shadow runs per local day (one run = one candidate on one review). */
  dailyCap: number;
  /** Candidate ids such as `codex:<model>`. */
  candidates: string[];
}

/**
 * One comparison: one review × one candidate × one reviewer role.
 *
 * NOTE: Carries verdicts, hashes, counts and ids only — never diff text, file
 * names or finding text.
 */
export interface CandidateShadowRow {
  taskId: number;
  role: string;
  candidateKey: string;
  /** Verdict of the seat that decided, in the same role. */
  currentVerdict: ReviewVerdict;
  candidateVerdict: ReviewVerdict;
  /** Null when either side did not judge. */
  match: boolean | null;
  /** Hashes of criterion + severity reported by one side only. */
  candidateOnlyHashes: string[];
  currentOnlyHashes: string[];
  /** Findings that name no criterion, so they cannot be paired. */
  uncriteriaCount: { candidate: number; current: number };
  currentDurationMs: number | null;
  candidateDurationMs: number | null;
  currentTokens: number | null;
  candidateTokens: number | null;
  diffFingerprint: string;
  /** When the current seats answered — later problems are compared against this. */
  reviewedAt: string;
  /** The daily slot this run took. Absent on rows written before slots were stored. */
  reservationId?: string;
  /** Company and model of the candidate. Absent on rows written before task 1817. */
  vendor?: ModelVendor;
  model?: string;
}

/**
 * A call that never answered, kept for the Antigravity route only.
 *
 * NOTE: Deliberately lacks the comparison's fields, so the ledger's reader skips
 * it and it can never hide a later comparison of the same diff and role.
 */
export interface CandidateFailureRow {
  kind: 'failure';
  taskId: number;
  role: string;
  candidateKey: string;
  vendor: ModelVendor;
  model: string;
  reason: 'error' | 'timeout';
  diffFingerprint: string;
  reviewedAt: string;
  reservationId: string;
}

/** How one candidate has done so far. */
export interface CandidateSummary {
  candidateKey: string;
  /** Judged records in the window. */
  count: number;
  matched: number;
  mismatched: number;
  unknown: number;
  agreement: number | null;
  candidatePassed: number;
  candidateBounced: number;
  currentPassed: number;
  currentBounced: number;
  candidateBounceRate: number | null;
  currentBounceRate: number | null;
  candidateOnlyFindings: number;
  currentOnlyFindings: number;
  avgCandidateDurationMs: number | null;
  avgCurrentDurationMs: number | null;
  avgCandidateTokens: number | null;
  avgCurrentTokens: number | null;
  meetsCriteria: boolean;
}
